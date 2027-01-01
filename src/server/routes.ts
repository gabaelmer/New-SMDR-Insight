import crypto from 'crypto';
import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { z } from 'zod';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  clearSessionCookie,
  DUMMY_PASSWORD_HASH,
  envPasscodeConfigured,
  extractCookieToken,
  hasAdminUser,
  hashPassword,
  logAudit,
  recordLoginFailure,
  requireAuth,
  requireRole,
  setSessionCookie,
  signToken,
  verifyCookieCsrf,
  verifyPassword,
  verifyToken,
  type UserRole,
} from './auth.ts';
import { parseDelimitedRow } from '../lib/csv.ts';
import {
  ARCHIVES_DIR,
  BACKUPS_DIR,
  BackupRestoreInProgressError,
  db,
  DB_PATH,
  escapeLikePattern,
  IMPORTS_DIR,
  isDatabaseRestoreInProgress,
  REPORTS_DIR,
  restoreDatabaseFromBackupFile,
  SPOOL_DIR,
} from './db.ts';
import {
  assignExtensionToEmployee,
  batchResolveCallParties,
  ExtensionAssignmentConflictError,
  ExtensionValidationError,
  getActiveExtensionAssignment,
  getPbxTodayIso,
  isValidCalendarIsoDate,
  resolveLegParties,
  syncUnknownExtensionRegistryState,
  unassignExtension,
  type ResolvableCallInput,
} from './extensionResolver.ts';
import {
  getLockedPeriodForDate,
  hasLockedReferencesForEntity,
  isRateEntityLocked,
  OPEN_PERIOD_CALL_PREDICATE,
} from './periodLocks.ts';
import {
  getDeliverySummaryCounts,
  getPublicNotificationSettings,
  isDeliveryInFlight,
  processNotificationOutbox,
  sendTestNotification,
  updateNotificationSettings,
  validateEmailListStrict,
} from './notifications.ts';
import {
  computeNextRunAfter,
  getReportDeliveryStatus,
  parseScheduleFrequency,
  processDueReportSchedules,
  runReportScheduleNow,
} from './reportScheduler.ts';
import {
  detectColumnMapping,
  exportReconciliationCsv,
  getReconciliationBatchDetail,
  listReconciliationBatches,
  parseCsvTable,
  runCarrierReconciliation,
} from './reconciliation.ts';
import {
  getDataRetentionPolicy,
  isRetentionInProgress,
  listArchiveFiles,
  previewDataRetention,
  runDataRetention,
  saveDataRetentionPolicy,
} from './retention.ts';
import {
  buildReportDataset,
  escapeCsvCell,
  normalizeReportFilters,
  queryReportDrilldownCalls,
  REPORT_CATALOG,
  REPORT_GROUP_OPTIONS,
  REPORT_GROUP_SET,
  type ReportGroupBy,
  type ReportViewMode,
  writeReportExportFile,
} from './reports.ts';
import { classifyPhilippineNumber, type AreaCodeRule } from './smdr/classifier.ts';
import {
  importHistoricalSmdrContent,
  replayPendingRawRecords,
  reprocessQuarantinedRecords,
  smdrCollector,
  testTcpConnectivity,
} from './smdr/collector.ts';
import { processAndCorrelateParsedLeg } from './smdr/correlator.ts';
import { parseSmdrRecord } from './smdr/parser.ts';
import {
  AUTO_DETECT_PROFILE_CODE,
  AUTO_DETECT_PROFILE_META,
  RECOMMENDED_MIVB_SMDR_OPTIONS,
  SMDR_PROFILES,
} from './smdr/profiles.ts';
import {
  calculateChargeFromRule,
  phpToCentavos,
  rateClassifiedCall,
  roundPercentHalfUp,
  type RatingPatternRule,
} from './smdr/rating.ts';
import { emitSimulatedBurst, getSimulatorStatus } from './smdr/simulator.ts';
import { resolveEffectiveRateVersion, resolveTariffContextForCall } from './smdr/tariffResolver.ts';
import {
  getControllerTimeZone,
  getEnterpriseDefaultTimeZone,
  getZonedParts,
  isValidIanaTimeZone,
  utcIsoToLocalDate,
  utcIsoToLocalDateHour,
} from './smdr/timezone.ts';
import { getUiThemeSettings, saveUiThemeSettings } from './theme.ts';

const upload = multer({
  dest: IMPORTS_DIR,
  limits: { fileSize: 5 * 1024 * 1024 },
});

const backupUpload = multer({
  dest: IMPORTS_DIR,
  limits: { fileSize: 50 * 1024 * 1024 },
});

const REPORT_ID_SET = new Set(REPORT_CATALOG.map((r) => r.id));
const PROFILE_CODE_SET = new Set([AUTO_DETECT_PROFILE_CODE, ...Object.keys(SMDR_PROFILES)]);

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function parsePositiveInt(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val > 0 ? val : null;
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const parsed = Number(val.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function resolveExistingContainedFile(baseDir: string, fileName: string): string | null {
  const cleanName = path.basename(String(fileName || ''));
  if (!cleanName || cleanName === '.' || cleanName === '..') {
    return null;
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, cleanName);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  try {
    const lst = fs.lstatSync(resolvedTarget);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realBase = fs.realpathSync(resolvedBase);
    const realTarget = fs.realpathSync(resolvedTarget);
    if (!realTarget.startsWith(realBase + path.sep)) return null;
    return fs.statSync(realTarget).isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

export function resolveUploadedImportFile(filePath: string): string | null {
  if (!filePath || typeof filePath !== 'string') return null;
  const resolvedBase = path.resolve(IMPORTS_DIR);
  const resolvedTarget = path.resolve(filePath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  try {
    const lst = fs.lstatSync(resolvedTarget);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const realBase = fs.realpathSync(resolvedBase);
    const realTarget = fs.realpathSync(resolvedTarget);
    if (!realTarget.startsWith(realBase + path.sep)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

export function parseNonNegativeInt(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isSafeInteger(val) && val >= 0 ? val : null;
  }
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    const parsed = Number(val.trim());
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
    return false;
  }
  const dt = new Date(`${val}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === val;
}

function getDepartmentScope(user?: { role: UserRole; departmentId: number | null }): {
  scoped: boolean;
  departmentId: number | null;
} {
  if (
    user?.role === 'Department Manager' ||
    user?.role === 'Supervisor' ||
    user?.role === 'Employee' ||
    (user?.role === 'Billing Administrator' && user.departmentId != null)
  ) {
    return { scoped: true, departmentId: user.departmentId ?? null };
  }
  return { scoped: false, departmentId: null };
}

export function isSafeRegexPattern(pattern: string): { ok: boolean; error?: string } {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 60) {
    return { ok: false, error: 'Digit pattern must be 1 to 60 characters.' };
  }
  if (trimmed === '*') return { ok: true };
  // Reject nested quantifiers / catastrophic backtracking constructs like (a+)+, ([0-9]*)*,
  // quantified alternation groups like (a|aa)+, backreferences, and lookaround assertions.
  if (
    /(\+|\*|\{\d+,?\d*\})\s*\)*\s*(\+|\*|\?|\{\d+,?\d*\})/.test(trimmed) ||
    /\([^)]*(\+|\*|\{\d)[^)]*\)\s*(\+|\*|\{)/.test(trimmed) ||
    /\([^)]*\|[^)]*\)\s*(\+|\*|\{\d)/.test(trimmed) ||
    /\\[1-9]/.test(trimmed) ||
    /\(\?[=<!]/.test(trimmed)
  ) {
    return { ok: false, error: 'Digit pattern contains unsafe regex constructs.' };
  }
  try {
    new RegExp(trimmed);
    return { ok: true };
  } catch {
    return { ok: false, error: 'Invalid digit pattern syntax. Use "*" or a valid regular expression (e.g. ^09).' };
  }
}

function getDefaultPbxId(): number | null {
  const row = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;
  return row?.id ?? null;
}

function getDefaultControllerTimeZone(): string {
  const pbxId = getDefaultPbxId();
  return pbxId ? getControllerTimeZone(pbxId) : getEnterpriseDefaultTimeZone();
}

class BootstrapAlreadyConfiguredError extends Error {}

export const apiRouter = express.Router();

apiRouter.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'smdr-insight',
    timestamp: new Date().toISOString(),
    simulator: getSimulatorStatus(),
  });
});

// Auth & First-Run Admin Claim
apiRouter.get('/auth/status', (_req, res) => {
  const adminExists = hasAdminUser();
  const envConfigured = envPasscodeConfigured();
  const needsBootstrap = !adminExists && !envConfigured;
  const enterprise = db.prepare('SELECT name, commissioned FROM enterprises ORDER BY id LIMIT 1').get() as
    | { name: string; commissioned: number }
    | undefined;
  const primarySite = db.prepare('SELECT name, home_area_code FROM sites ORDER BY id LIMIT 1').get() as
    | { name: string; home_area_code: string }
    | undefined;
  const primaryPbx = db.prepare('SELECT ip_address, smdr_port, home_area_code FROM pbx_systems ORDER BY id LIMIT 1').get() as
    | { ip_address: string; smdr_port: number; home_area_code: string }
    | undefined;
  const areaCodes = db
    .prepare("SELECT area_code, area_name, region, subscriber_length FROM area_codes WHERE status = 'active' ORDER BY area_code")
    .all() as Array<{ area_code: string; area_name: string; region: string; subscriber_length: number }>;

  const uncommissionedFreshSetup = needsBootstrap && !enterprise?.commissioned;

  res.json({
    needsBootstrap,
    envPasscodeActive: envConfigured,
    enterpriseName: uncommissionedFreshSetup ? '' : (enterprise?.name || 'SMDR Insight'),
    ...(needsBootstrap
      ? {
          pbxLocation: uncommissionedFreshSetup ? '' : (primarySite?.name || 'Manila HQ'),
          pbxHomeAreaCode: primaryPbx?.home_area_code ?? primarySite?.home_area_code ?? '02',
          pbxIpAddress: primaryPbx?.ip_address ?? '127.0.0.1',
          pbxSmdrPort: primaryPbx?.smdr_port ?? 11752,
          areaCodes,
        }
      : {}),
    timeZone: getEnterpriseDefaultTimeZone(),
    uiTheme: getUiThemeSettings(),
  });
});

apiRouter.get('/system/theme', (_req, res) => {
  res.json(getUiThemeSettings());
});

apiRouter.put('/system/theme', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    designStyle: z.enum(['glass', 'solid']).optional(),
    colorMode: z.enum(['light', 'dark']).optional(),
    glassBlurPx: z.number().int().min(8).max(32).optional(),
    glassTintPct: z.number().int().min(45).max(92).optional(),
    accentHue: z.enum(['teal', 'sky', 'purple', 'emerald', 'wood', 'burgundy']).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid UI theme settings', issues: parsed.error.issues });
    return;
  }
  const updated = saveUiThemeSettings({ ...parsed.data, designStyle: 'glass' });
  logAudit(
    req.user!.username,
    'UPDATE_UI_THEME',
    'system_settings',
    'ui_theme',
    `Style=${updated.designStyle}, Mode=${updated.colorMode}, Blur=${updated.glassBlurPx}px, Tint=${updated.glassTintPct}%, Accent=${updated.accentHue}`
  );
  res.json({ uiTheme: updated });
});

apiRouter.post('/auth/bootstrap', (req, res) => {
  if (hasAdminUser() || envPasscodeConfigured()) {
    res.status(409).json({ error: 'Administrator account already configured.' });
    return;
  }
  const schema = z.object({
    username: z.string().trim().min(3, 'Username must be at least 3 characters.').max(40, 'Username must be 40 characters or fewer.'),
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(80, 'Full name must be 80 characters or fewer.'),
    email: z.string().trim().email('Please enter a valid email address.'),
    password: z.string().min(8, 'Password must be at least 8 characters.').max(128, 'Password must be 128 characters or fewer.'),
    enterpriseName: z.string().trim().min(2, 'Enterprise name must be at least 2 characters.').max(120, 'Enterprise name must be 120 characters or fewer.').optional(),
    pbxLocation: z.string().trim().min(2, 'PBX location must be at least 2 characters.').max(120, 'PBX location must be 120 characters or fewer.').optional(),
    pbxHomeAreaCode: z.string().trim().regex(/^0\d{1,3}$/, 'Home area code must start with 0 followed by 1 to 3 digits (e.g., 02 or 032).').optional(),
    pbxName: z.string().trim().min(2, 'PBX name must be at least 2 characters.').max(80, 'PBX name must be 80 characters or fewer.').optional(),
    pbxIpAddress: z.string().trim().min(3, 'PBX IP address must be at least 3 characters.').max(120, 'PBX IP address must be 120 characters or fewer.').optional(),
    pbxSmdrPort: z.number().int().min(1, 'SMDR port must be between 1 and 65535.').max(65535, 'SMDR port must be between 1 and 65535.').optional(),
    clearSampleCalls: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid setup details', issues: parsed.error.issues });
    return;
  }

  const {
    username,
    fullName,
    email,
    password,
    enterpriseName,
    pbxLocation,
    pbxHomeAreaCode,
    pbxName,
    pbxIpAddress,
    pbxSmdrPort,
    clearSampleCalls,
  } = parsed.data;
  const passwordHash = hashPassword(password);

  let createdUserId = 0;
  let updatedPbxId: number | null = null;
  let shouldReconnectPbx = false;

  try {
    db.transaction(() => {
      if (hasAdminUser() || envPasscodeConfigured()) {
        throw new BootstrapAlreadyConfiguredError('Administrator account already configured.');
      }

      const info = db
        .prepare(
          "INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, ?, ?, 'Super Administrator', ?, 1)"
        )
        .run(username.trim(), fullName.trim(), email.trim(), passwordHash);
      createdUserId = Number(info.lastInsertRowid);

      if (enterpriseName) {
        db.prepare('UPDATE enterprises SET name = ?, commissioned = 1').run(enterpriseName.trim());
      } else {
        db.prepare('UPDATE enterprises SET commissioned = 1').run();
      }

      const primarySite = db.prepare('SELECT id, name, home_area_code FROM sites ORDER BY id LIMIT 1').get() as
        | { id: number; name: string; home_area_code: string }
        | undefined;
      if (primarySite && (pbxLocation || pbxHomeAreaCode)) {
        db.prepare('UPDATE sites SET name = ?, home_area_code = ? WHERE id = ?').run(
          pbxLocation ? pbxLocation.trim() : primarySite.name,
          pbxHomeAreaCode ?? primarySite.home_area_code,
          primarySite.id
        );
      }

      const primaryPbx = db
        .prepare('SELECT id, name, ip_address, smdr_port, home_area_code, collection_enabled FROM pbx_systems ORDER BY id LIMIT 1')
        .get() as
        | { id: number; name: string; ip_address: string; smdr_port: number; home_area_code: string; collection_enabled: number }
        | undefined;
      if (primaryPbx && (pbxName || pbxIpAddress || pbxSmdrPort || pbxLocation || pbxHomeAreaCode)) {
        const nextIp = pbxIpAddress ? pbxIpAddress.trim() : primaryPbx.ip_address;
        const nextPort = pbxSmdrPort ?? primaryPbx.smdr_port;
        const nextAreaCode = pbxHomeAreaCode ?? primaryPbx.home_area_code;
        const isLoopback = nextIp === '127.0.0.1' || nextIp === 'localhost' || nextIp === '::1';
        let nextPbxName = primaryPbx.name;
        if (pbxName) {
          nextPbxName = pbxName.trim();
        } else if ((primaryPbx.name.includes('Simulator') || primaryPbx.name === 'MiVB-HQ Primary') && !isLoopback) {
          const locationLabel = (pbxLocation?.trim() || primarySite?.name || 'Main').slice(0, 50);
          nextPbxName = `${locationLabel} MiVB`;
        }
        db.prepare('UPDATE pbx_systems SET name = ?, ip_address = ?, smdr_port = ?, home_area_code = ? WHERE id = ?').run(
          nextPbxName,
          nextIp,
          nextPort,
          nextAreaCode,
          primaryPbx.id
        );
        if (primaryPbx.collection_enabled && (nextIp !== primaryPbx.ip_address || nextPort !== primaryPbx.smdr_port)) {
          updatedPbxId = primaryPbx.id;
          shouldReconnectPbx = true;
        }
      }

      if (clearSampleCalls) {
        db.prepare('DELETE FROM alert_events').run();
        db.prepare('DELETE FROM call_charges').run();
        db.prepare('DELETE FROM call_legs').run();
        db.prepare('DELETE FROM logical_calls').run();
        db.prepare('DELETE FROM smdr_parse_errors').run();
        db.prepare('DELETE FROM raw_smdr_records').run();
        db.prepare('DELETE FROM smdr_import_batches').run();
        db.prepare('DELETE FROM pbx_connection_events').run();
        db.prepare('DELETE FROM billing_adjustments').run();
        db.prepare('DELETE FROM unknown_extensions').run();
        db.prepare('DELETE FROM extension_assignments').run();
        db.prepare('DELETE FROM extensions').run();
        db.prepare('DELETE FROM employees').run();
        db.prepare('DELETE FROM account_codes').run();
        db.prepare('DELETE FROM trunks').run();
        db.prepare('DELETE FROM trunk_groups').run();
        db.prepare('DELETE FROM cost_centers').run();
        db.prepare('UPDATE users SET department_id = NULL').run();
        db.prepare('DELETE FROM departments').run();
        db.prepare('DELETE FROM report_schedule_runs').run();
        db.prepare('DELETE FROM report_schedules').run();
        db.prepare('UPDATE pbx_systems SET records_received = 0, error_count = 0, last_record_at = NULL').run();
      }
    })();
  } catch (err) {
    if (err instanceof BootstrapAlreadyConfiguredError) {
      res.status(409).json({ error: err.message });
      return;
    }
    throw err;
  }

  if (shouldReconnectPbx && updatedPbxId !== null) {
    smdrCollector.connectController(updatedPbxId);
  }

  const resolvedEnterpriseName =
    (db.prepare('SELECT name FROM enterprises ORDER BY id LIMIT 1').get() as { name: string } | undefined)?.name ??
    'SMDR Insight';

  const user = {
    id: createdUserId,
    username: username.trim(),
    fullName: fullName.trim(),
    email: email.trim(),
    role: 'Super Administrator' as UserRole,
    departmentId: null,
  };
  const detailParts = [
    'First-run Super Administrator claimed.',
    enterpriseName ? `Company=${enterpriseName.trim()}` : null,
    pbxLocation ? `Location=${pbxLocation.trim()}` : null,
    pbxHomeAreaCode ? `Area=${pbxHomeAreaCode}` : null,
    pbxIpAddress ? `MiVB_IP=${pbxIpAddress.trim()}${pbxSmdrPort ? `:${pbxSmdrPort}` : ''}` : null,
    clearSampleCalls ? 'Sample demo calls cleared for production.' : null,
  ].filter(Boolean);
  logAudit(user.username, 'ADMIN_BOOTSTRAP', 'user', user.id, detailParts.join(' '));
  const token = signToken(user);
  setSessionCookie(req, res, token);
  res.status(201).json({ token, user, enterpriseName: resolvedEnterpriseName });
});

apiRouter.post('/auth/login', (req, res) => {
  const schema = z.object({
    username: z.string().min(1).max(60),
    password: z.string().min(1).max(256),
    rememberMe: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  const { username, password, rememberMe } = parsed.data;
  const sessionOpts = { rememberMe: Boolean(rememberMe) };
  const clientIp = req.ip || 'unknown';
  const rateStatus = checkLoginRateLimit(clientIp, username);
  if (!rateStatus.allowed) {
    res.setHeader('Retry-After', String(rateStatus.retryAfterSec));
    res.status(429).json({
      error: `Too many failed sign-in attempts. Please try again in ${Math.ceil(rateStatus.retryAfterSec / 60)} minute(s).`,
    });
    return;
  }

  // Support ADMIN_PASSCODE environment override when configured
  const adminPasscode = process.env.ADMIN_PASSCODE || '';
  const passcodeMatches =
    envPasscodeConfigured() &&
    adminPasscode.length > 0 &&
    crypto.timingSafeEqual(
      crypto.createHash('sha256').update(password).digest(),
      crypto.createHash('sha256').update(adminPasscode).digest()
    );
  if (username.trim().toLowerCase() === 'admin' && passcodeMatches) {
    clearLoginFailures(clientIp, username);
    let adminRow = db
      .prepare("SELECT id, username, full_name, email, role, department_id, active FROM users WHERE LOWER(TRIM(username)) = 'admin'")
      .get() as
      | {
          id: number;
          username: string;
          full_name: string;
          email: string;
          role: UserRole;
          department_id: number | null;
          active: number;
        }
      | undefined;
    if (adminRow && !adminRow.active) {
      recordLoginFailure(clientIp, username);
      res.status(401).json({ error: 'Invalid credentials or inactive account.' });
      return;
    }
    if (!adminRow) {
      const ins = db
        .prepare(
          "INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES ('admin', 'System Administrator', 'admin@localhost', 'Super Administrator', ?, 1)"
        )
        .run(hashPassword(password));
      adminRow = {
        id: Number(ins.lastInsertRowid),
        username: 'admin',
        full_name: 'System Administrator',
        email: 'admin@localhost',
        role: 'Super Administrator',
        department_id: null,
        active: 1,
      };
    }
    const sessionUser = {
      id: adminRow.id,
      username: adminRow.username,
      fullName: adminRow.full_name,
      email: adminRow.email,
      role: adminRow.role,
      departmentId: adminRow.department_id,
    };
    db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(adminRow.id);
    logAudit(
      sessionUser.username,
      'LOGIN',
      'session',
      adminRow.id,
      rememberMe ? 'Authenticated via ADMIN_PASSCODE (extended session)' : 'Authenticated via ADMIN_PASSCODE'
    );
    const token = signToken(sessionUser, sessionOpts);
    setSessionCookie(req, res, token, sessionOpts);
    res.json({ token, user: sessionUser });
    return;
  }

  const row = db
    .prepare('SELECT id, username, full_name, email, role, department_id, password_hash, active FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))')
    .get(username.trim()) as
    | {
        id: number;
        username: string;
        full_name: string;
        email: string;
        role: UserRole;
        department_id: number | null;
        password_hash: string;
        active: number;
      }
    | undefined;

  const hashToVerify = row && row.active ? row.password_hash : DUMMY_PASSWORD_HASH;
  const passwordMatches = verifyPassword(password, hashToVerify);
  if (!row || !row.active || !passwordMatches) {
    recordLoginFailure(clientIp, username);
    res.status(401).json({ error: 'Invalid credentials or inactive account.' });
    return;
  }

  clearLoginFailures(clientIp, username);
  db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(row.id);
  const sessionUser = {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    email: row.email,
    role: row.role,
    departmentId: row.department_id,
  };
  logAudit(
    sessionUser.username,
    'LOGIN',
    'session',
    row.id,
    rememberMe ? 'User authenticated (extended session)' : 'User authenticated'
  );
  const token = signToken(sessionUser, sessionOpts);
  setSessionCookie(req, res, token, sessionOpts);
  res.json({ token, user: sessionUser });
});

apiRouter.post('/auth/logout', (req, res) => {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const cookieToken = extractCookieToken(req);

  if (!bearerToken && cookieToken && !verifyCookieCsrf(req)) {
    res.status(403).json({ error: 'Cross-origin request blocked' });
    return;
  }

  const activeToken = bearerToken || cookieToken;
  if (activeToken) {
    const user = verifyToken(activeToken);
    if (user) {
      logAudit(user.username, 'LOGOUT', 'session', user.id, 'User signed out');
    }
  }

  clearSessionCookie(req, res);
  res.json({ ok: true });
});

apiRouter.get('/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user, timeZone: getEnterpriseDefaultTimeZone() });
});

apiRouter.put('/auth/password', requireAuth, (req, res) => {
  const schema = z.object({
    currentPassword: z.string().min(1, 'Current password is required.').max(256),
    newPassword: z.string().min(8, 'New password must be at least 8 characters.').max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid password change payload.' });
    return;
  }

  const { currentPassword, newPassword } = parsed.data;
  if (currentPassword === newPassword) {
    res.status(400).json({ error: 'New password must be different from your current password.' });
    return;
  }

  const row = db
    .prepare(
      'SELECT id, username, full_name, email, role, department_id, password_hash, token_version, active FROM users WHERE id = ?'
    )
    .get(req.user!.id) as
    | {
        id: number;
        username: string;
        full_name: string;
        email: string;
        role: UserRole;
        department_id: number | null;
        password_hash: string;
        token_version: number;
        active: number;
      }
    | undefined;

  if (!row || !row.active) {
    res.status(401).json({ error: 'Account not found or inactive.' });
    return;
  }

  if (!verifyPassword(currentPassword, row.password_hash)) {
    res.status(400).json({ error: 'Current password is incorrect.' });
    return;
  }

  const nextTokenVersion = row.token_version + 1;
  const nextHash = hashPassword(newPassword);
  db.prepare(
    "UPDATE users SET password_hash = ?, token_version = ?, password_changed_at = datetime('now') WHERE id = ?"
  ).run(nextHash, nextTokenVersion, row.id);

  const refreshedUser = {
    id: row.id,
    username: row.username,
    fullName: row.full_name,
    email: row.email,
    role: row.role,
    departmentId: row.department_id,
    tokenVersion: nextTokenVersion,
  };
  const newToken = signToken(refreshedUser);
  setSessionCookie(req, res, newToken);

  logAudit(row.username, 'CHANGE_OWN_PASSWORD', 'users', row.id, 'User changed their own account password');
  res.json({
    ok: true,
    token: newToken,
    user: refreshedUser,
    envPasscodeNotice:
      envPasscodeConfigured() && row.username.toLowerCase() === 'admin'
        ? 'ADMIN_PASSCODE environment override is still enabled on the server.'
        : undefined,
  });
});

// Dashboard Summary
apiRouter.get('/dashboard/summary', requireAuth, (req, res) => {
  let siteId: number | null = null;
  if (req.query.siteId !== undefined && req.query.siteId !== '') {
    siteId = parsePositiveInt(req.query.siteId);
    if (!siteId) {
      res.status(400).json({ error: 'Invalid siteId query parameter' });
      return;
    }
  }
  let startDate: string | null = null;
  if (req.query.startDate !== undefined && req.query.startDate !== '') {
    if (!isValidIsoDate(req.query.startDate)) {
      res.status(400).json({ error: 'Invalid startDate query parameter (expected YYYY-MM-DD)' });
      return;
    }
    startDate = req.query.startDate;
  }
  let endDate: string | null = null;
  if (req.query.endDate !== undefined && req.query.endDate !== '') {
    if (!isValidIsoDate(req.query.endDate)) {
      res.status(400).json({ error: 'Invalid endDate query parameter (expected YYYY-MM-DD)' });
      return;
    }
    endDate = req.query.endDate;
  }

  const where: string[] = ['1=1'];
  const params: unknown[] = [];
  if (siteId) {
    where.push('site_id = ?');
    params.push(siteId);
  }
  if (startDate) {
    where.push('COALESCE(local_business_date, substr(started_at, 1, 10)) >= ?');
    params.push(startDate);
  }
  if (endDate) {
    where.push('COALESCE(local_business_date, substr(started_at, 1, 10)) <= ?');
    params.push(endDate);
  }
  const deptScope = getDepartmentScope(req.user);
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      where.push('department_id = ?');
      params.push(deptScope.departmentId);
    } else {
      where.push('1 = 0');
    }
  }
  const whereSql = where.join(' AND ');
  const lcWhereSql = whereSql.replace(/\b(site_id|started_at|local_business_date|department_id)\b/g, 'lc.$1');

  const kpis = db
    .prepare(
      `SELECT COUNT(*) as totalCalls,
              COALESCE(SUM(CASE WHEN direction = 'OUTBOUND' THEN 1 ELSE 0 END), 0) as outboundCalls,
              COALESCE(SUM(CASE WHEN direction = 'INBOUND' THEN 1 ELSE 0 END), 0) as inboundCalls,
              COALESCE(SUM(CASE WHEN direction = 'INTERNAL' THEN 1 ELSE 0 END), 0) as internalCalls,
              COALESCE(SUM(CASE WHEN outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answeredCalls,
              COALESCE(SUM(CASE WHEN outcome != 'ANSWERED' THEN 1 ELSE 0 END), 0) as unansweredCalls,
              COALESCE(SUM(CASE WHEN billing_status = 'UNRATED' THEN 1 ELSE 0 END), 0) as unratedCalls,
              COALESCE(SUM(total_duration_sec), 0) as totalDurationSec,
              COALESCE(SUM(base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(subscriber_charge_centavos), 0) as subscriberChargeCentavos,
              COALESCE(SUM(tax_centavos), 0) as taxCentavos
       FROM logical_calls WHERE ${whereSql}`
    )
    .get(...params) as Record<string, number>;

  const totalCallsNum = Number(kpis.totalCalls ?? 0);
  const answeredCallsNum = Number(kpis.answeredCalls ?? 0);
  const asrPct = totalCallsNum > 0 ? Math.round((answeredCallsNum / totalCallsNum) * 1000) / 10 : 0;
  const avgCallCostCentavos = totalCallsNum > 0 ? Math.round(Number(kpis.subscriberChargeCentavos ?? 0) / totalCallsNum) : 0;
  const avgDurationSec = totalCallsNum > 0 ? Math.round(Number(kpis.totalDurationSec ?? 0) / totalCallsNum) : 0;
  kpis.asrPct = asrPct;
  kpis.avgCallCostCentavos = avgCallCostCentavos;
  kpis.avgDurationSec = avgDurationSec;

  const byDestination = db
    .prepare(
      `SELECT destination_type as name, COUNT(*) as count,
              COALESCE(SUM(total_duration_sec), 0) as durationSec,
              COALESCE(SUM(base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(subscriber_charge_centavos), 0) as subscriberChargeCentavos,
              COALESCE(SUM(tax_centavos), 0) as taxCentavos
       FROM logical_calls WHERE ${whereSql}
       GROUP BY destination_type ORDER BY subscriberChargeCentavos DESC, count DESC`
    )
    .all(...params);

  const rawByHour = db
    .prepare(
      `SELECT local_hour_tz(lc.started_at, COALESCE(NULLIF(TRIM(p_tz.timezone), ''), NULLIF(TRIM(s_tz.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila')) as hour,
              COUNT(*) as totalCalls,
              COALESCE(SUM(CASE WHEN lc.direction = 'OUTBOUND' THEN 1 ELSE 0 END), 0) as outbound,
              COALESCE(SUM(CASE WHEN lc.direction = 'INBOUND' THEN 1 ELSE 0 END), 0) as inbound,
              COALESCE(SUM(CASE WHEN lc.direction = 'INTERNAL' THEN 1 ELSE 0 END), 0) as internal,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered,
              COUNT(DISTINCT NULLIF(TRIM(lc.extension_number), '')) as activeExtensions,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as costCentavos
       FROM logical_calls lc
       LEFT JOIN pbx_systems p_tz ON p_tz.id = lc.pbx_id
       LEFT JOIN sites s_tz ON s_tz.id = p_tz.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s_tz.enterprise_id
       WHERE ${lcWhereSql}
       GROUP BY hour
       ORDER BY hour ASC`
    )
    .all(...params) as Array<{
    hour: string;
    totalCalls: number;
    outbound: number;
    inbound: number;
    internal: number;
    answered: number;
    activeExtensions: number;
    baseCostCentavos: number;
    costCentavos: number;
  }>;

  const byHour = rawByHour.map((row, idx, arr) => {
    const start = Math.max(0, idx - 1);
    const slice = arr.slice(start, Math.min(arr.length, idx + 2));
    const baselineCostCentavos = Math.round(
      slice.reduce((acc, item) => acc + item.costCentavos, 0) / Math.max(1, slice.length)
    );
    const baselineCalls = Math.round(
      slice.reduce((acc, item) => acc + item.totalCalls, 0) / Math.max(1, slice.length)
    );
    return { ...row, baselineCostCentavos, baselineCalls };
  });

  const rawByDay = db
    .prepare(
      `SELECT COALESCE(local_business_date, substr(started_at, 1, 10)) as date,
              COUNT(*) as totalCalls,
              COALESCE(SUM(CASE WHEN direction = 'OUTBOUND' THEN 1 ELSE 0 END), 0) as outbound,
              COALESCE(SUM(CASE WHEN direction = 'INBOUND' THEN 1 ELSE 0 END), 0) as inbound,
              COALESCE(SUM(CASE WHEN direction = 'INTERNAL' THEN 1 ELSE 0 END), 0) as internal,
              COALESCE(SUM(CASE WHEN outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answered,
              COUNT(DISTINCT NULLIF(TRIM(extension_number), '')) as activeExtensions,
              COALESCE(SUM(base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(subscriber_charge_centavos), 0) as chargeCentavos
       FROM logical_calls WHERE ${whereSql}
       GROUP BY COALESCE(local_business_date, substr(started_at, 1, 10))
       ORDER BY date ASC`
    )
    .all(...params) as Array<{
    date: string;
    totalCalls: number;
    outbound: number;
    inbound: number;
    internal: number;
    answered: number;
    activeExtensions: number;
    baseCostCentavos: number;
    chargeCentavos: number;
  }>;

  const byDay = rawByDay.map((row, idx, arr) => {
    const start = Math.max(0, idx - 2);
    const slice = arr.slice(start, idx + 1);
    const baselineCentavos = Math.round(
      slice.reduce((acc, item) => acc + item.chargeCentavos, 0) / Math.max(1, slice.length)
    );
    const baselineCalls = Math.round(
      slice.reduce((acc, item) => acc + item.totalCalls, 0) / Math.max(1, slice.length)
    );
    return { ...row, baselineCentavos, baselineCalls };
  });

  const byDepartment = db
    .prepare(
      `SELECT d.id as departmentId,
              COALESCE(d.name, 'Unassigned') as name,
              COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answeredCalls,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as chargeCentavos,
              COALESCE(SUM(lc.tax_centavos), 0) as taxCentavos
       FROM logical_calls lc
       LEFT JOIN departments d ON d.id = lc.department_id
       WHERE ${lcWhereSql}
       GROUP BY d.id ORDER BY chargeCentavos DESC, calls DESC`
    )
    .all(...params);

  const deptRuleRow = db
    .prepare("SELECT threshold_value, enabled FROM alert_rules WHERE rule_type = 'dept_spend_limit' LIMIT 1")
    .get() as { threshold_value: number; enabled: number } | undefined;
  const deptSpendLimitCentavos =
    deptRuleRow && deptRuleRow.enabled && deptRuleRow.threshold_value > 0
      ? Number(deptRuleRow.threshold_value)
      : null;

  const trunkGroupWhere = siteId ? 'WHERE tg.pbx_id IN (SELECT id FROM pbx_systems WHERE site_id = ?)' : '';
  const trunkGroupParams = siteId ? [...params, siteId] : params;
  const trunkGroups = db
    .prepare(
      `SELECT tg.id, tg.group_code as groupCode, tg.name, tg.trunk_type as trunkType,
              COUNT(lc.id) as calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as durationSec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as subscriberChargeCentavos
       FROM trunk_groups tg
       LEFT JOIN logical_calls lc ON lc.trunk_group_id = tg.id
         AND ${lcWhereSql}
       ${trunkGroupWhere}
       GROUP BY tg.id
       ORDER BY calls DESC, tg.id ASC`
    )
    .all(...trunkGroupParams);

  const rawTopExtensions = db
    .prepare(
      `SELECT lc.pbx_id as pbxId,
              p.name as pbxName,
              COALESCE(lc.extension_number, 'System') as extension,
              COALESCE(emp.full_name, 'Unassigned') as employeeName,
              COUNT(*) as calls,
              COALESCE(SUM(lc.total_duration_sec), 0) as durationSec,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as chargeCentavos
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       WHERE ${lcWhereSql}
       GROUP BY lc.pbx_id, lc.extension_number, emp.id
       ORDER BY chargeCentavos DESC, calls DESC LIMIT 6`
    )
    .all(...params) as Array<{
    pbxId: number;
    pbxName: string;
    extension: string;
    employeeName: string;
    calls: number;
    durationSec: number;
    chargeCentavos: number;
  }>;

  const topExtensions = rawTopExtensions.map((row) => ({
    ...row,
    extensionDisplay:
      row.extension !== 'System' && row.employeeName && row.employeeName !== 'Unassigned'
        ? `${row.employeeName} (${row.extension})`
        : row.extension,
  }));

  const controllersWhere: string[] = ['1=1'];
  const controllersParams: unknown[] = [];
  if (siteId) {
    controllersWhere.push('p.site_id = ?');
    controllersParams.push(siteId);
  }
  const controllers = db
    .prepare(
      `SELECT p.id, p.name, s.name as siteName, p.ip_address as ipAddress, p.smdr_port as smdrPort,
              p.status, p.collection_enabled as enabled, p.parser_profile as parserProfile,
              (SELECT r.detected_profile FROM raw_smdr_records r
               WHERE r.pbx_id = p.id AND r.parse_status = 'parsed' AND r.detected_profile IS NOT NULL
               ORDER BY r.id DESC LIMIT 1) as lastDetectedProfile,
              p.records_received as recordsReceived,
              p.error_count as errorCount, p.last_record_at as lastRecordAt
       FROM pbx_systems p JOIN sites s ON s.id = p.site_id
       WHERE ${controllersWhere.join(' AND ')}`
    )
    .all(...controllersParams) as Array<{
    id: number;
    name: string;
    siteName: string;
    ipAddress: string;
    smdrPort: number;
    status: string;
    enabled: number;
    parserProfile: string;
    lastDetectedProfile?: string | null;
    recordsReceived: number;
    errorCount: number;
    lastRecordAt: string | null;
  }>;

  const quarantineWhere = siteId
    ? 'resolved = 0 AND pbx_id IN (SELECT id FROM pbx_systems WHERE site_id = ?)'
    : 'resolved = 0';
  const openQuarantine = (
    (siteId
      ? db.prepare(`SELECT COUNT(*) as cnt FROM smdr_parse_errors WHERE ${quarantineWhere}`).get(siteId)
      : db.prepare(`SELECT COUNT(*) as cnt FROM smdr_parse_errors WHERE ${quarantineWhere}`).get()) as { cnt: number }
  ).cnt;

  const rawStatsWhere = siteId ? 'WHERE pbx_id IN (SELECT id FROM pbx_systems WHERE site_id = ?)' : '';
  const rawStats = (
    (siteId
      ? db
          .prepare(
            `SELECT COUNT(*) as totalRaw,
                    COALESCE(SUM(CASE WHEN parse_status = 'parsed' THEN 1 ELSE 0 END), 0) as parsedRaw
             FROM raw_smdr_records ${rawStatsWhere}`
          )
          .get(siteId)
      : db
          .prepare(
            `SELECT COUNT(*) as totalRaw,
                    COALESCE(SUM(CASE WHEN parse_status = 'parsed' THEN 1 ELSE 0 END), 0) as parsedRaw
             FROM raw_smdr_records`
          )
          .get()) as { totalRaw: number; parsedRaw: number }
  );

  const alertCountWhere: string[] = ['ae.acknowledged = 0'];
  const alertCountParams: unknown[] = [];
  if (siteId) {
    alertCountWhere.push('COALESCE(lc.site_id, p.site_id) = ?');
    alertCountParams.push(siteId);
  }
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      alertCountWhere.push('lc.department_id = ?');
      alertCountParams.push(deptScope.departmentId);
    } else {
      alertCountWhere.push('1 = 0');
    }
  }
  const openAlerts = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM alert_events ae
         LEFT JOIN logical_calls lc ON lc.id = ae.logical_call_id
         LEFT JOIN pbx_systems p ON p.id = ae.pbx_id
         WHERE ${alertCountWhere.join(' AND ')}`
      )
      .get(...alertCountParams) as { cnt: number }
  ).cnt;

  // Sparklines and half-over-half comparison deltas from real window buckets
  const metricSource =
    byDay.length >= 2
      ? byDay.slice(-12).map((d) => ({
          label: d.date,
          calls: d.totalCalls,
          answered: d.answered,
          chargeCentavos: d.chargeCentavos,
        }))
      : byHour.slice(-12).map((h) => ({
          label: `${h.hour}:00`,
          calls: h.totalCalls,
          answered: h.answered,
          chargeCentavos: h.costCentavos,
        }));

  const calcDeltaPct = (curr: number, prev: number): number | null => {
    if (prev <= 0) return curr > 0 ? 100 : null;
    return Math.round(((curr - prev) / prev) * 1000) / 10;
  };

  let callsDeltaPct: number | null = null;
  let answeredDeltaPct: number | null = null;
  let asrDeltaPct: number | null = null;
  let avgCostDeltaPct: number | null = null;
  let chargeDeltaPct: number | null = null;

  if (metricSource.length >= 2) {
    const mid = Math.floor(metricSource.length / 2);
    const prevHalf = metricSource.slice(0, mid);
    const currHalf = metricSource.slice(mid);
    const sumSide = (rows: typeof metricSource) => {
      const calls = rows.reduce((a, r) => a + r.calls, 0);
      const answered = rows.reduce((a, r) => a + r.answered, 0);
      const charge = rows.reduce((a, r) => a + r.chargeCentavos, 0);
      const asr = calls > 0 ? (answered / calls) * 100 : 0;
      const avgCost = calls > 0 ? charge / calls : 0;
      return { calls, answered, charge, asr, avgCost };
    };
    const pStats = sumSide(prevHalf);
    const cStats = sumSide(currHalf);
    callsDeltaPct = calcDeltaPct(cStats.calls, pStats.calls);
    answeredDeltaPct = calcDeltaPct(cStats.answered, pStats.answered);
    asrDeltaPct = Math.round((cStats.asr - pStats.asr) * 10) / 10;
    avgCostDeltaPct = calcDeltaPct(cStats.avgCost, pStats.avgCost);
    chargeDeltaPct = calcDeltaPct(cStats.charge, pStats.charge);
  }

  const keyMetrics = {
    answeredCalls: answeredCallsNum,
    asrPct,
    avgCallCostCentavos,
    callsDeltaPct,
    answeredDeltaPct,
    asrDeltaPct,
    avgCostDeltaPct,
    chargeDeltaPct,
    sparklines: {
      labels: metricSource.map((m) => m.label),
      calls: metricSource.map((m) => m.calls),
      answered: metricSource.map((m) => m.answered),
      asr: metricSource.map((m) => (m.calls > 0 ? Math.round((m.answered / m.calls) * 1000) / 10 : 0)),
      avgCostCentavos: metricSource.map((m) => (m.calls > 0 ? Math.round(m.chargeCentavos / m.calls) : 0)),
      chargeCentavos: metricSource.map((m) => m.chargeCentavos),
    },
  };

  // Weighted pipeline & collector health score
  const enabledControllers = controllers.filter((c) => Number(c.enabled) === 1);
  const connectedCount = enabledControllers.filter((c) => c.status === 'connected').length;
  const totalRaw = Number(rawStats?.totalRaw ?? 0);
  const parsedRaw = Number(rawStats?.parsedRaw ?? 0);
  const parsedPct = totalRaw > 0 ? Math.round((parsedRaw / totalRaw) * 1000) / 10 : 100;
  const ratedPct =
    totalCallsNum > 0 ? Math.round(((totalCallsNum - Number(kpis.unratedCalls ?? 0)) / totalCallsNum) * 1000) / 10 : 100;
  const connectivityPct =
    enabledControllers.length > 0 ? (connectedCount / enabledControllers.length) * 100 : 100;
  const scorePct =
    enabledControllers.length > 0
      ? Math.round(connectivityPct * 0.4 + parsedPct * 0.3 + ratedPct * 0.3)
      : Math.round(parsedPct * 0.5 + ratedPct * 0.5);
  const lastRecordAt = controllers.reduce<string | null>((latest, c) => {
    if (!c.lastRecordAt) return latest;
    if (!latest) return c.lastRecordAt;
    return c.lastRecordAt > latest ? c.lastRecordAt : latest;
  }, null);

  const health = {
    scorePct,
    statusLabel: scorePct >= 85 ? 'Normal' : scorePct >= 60 ? 'Attention' : 'Degraded',
    enabledCount: enabledControllers.length,
    connectedCount,
    totalControllers: controllers.length,
    totalRaw,
    parsedRaw,
    parsedPct,
    ratedPct,
    unresolvedQuarantine: openQuarantine,
    unratedCalls: Number(kpis.unratedCalls ?? 0),
    unansweredCalls: Number(kpis.unansweredCalls ?? 0),
    lastRecordAt,
  };

  // 6-month trend (scoped by siteId & department, independent of short dateWindow)
  const monthWhere: string[] = ['1=1'];
  const monthParams: unknown[] = [];
  if (siteId) {
    monthWhere.push('site_id = ?');
    monthParams.push(siteId);
  }
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      monthWhere.push('department_id = ?');
      monthParams.push(deptScope.departmentId);
    } else {
      monthWhere.push('1 = 0');
    }
  }
  const rawMonths = db
    .prepare(
      `SELECT substr(COALESCE(local_business_date, started_at), 1, 7) as month,
              COUNT(DISTINCT NULLIF(TRIM(extension_number), '')) as activeExtensions,
              COUNT(*) as calls,
              COALESCE(SUM(CASE WHEN outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answeredCalls,
              COALESCE(SUM(subscriber_charge_centavos), 0) as chargeCentavos
       FROM logical_calls
       WHERE ${monthWhere.join(' AND ')}
       GROUP BY substr(COALESCE(local_business_date, started_at), 1, 7)
       ORDER BY month DESC
       LIMIT 6`
    )
    .all(...monthParams) as Array<{
    month: string;
    activeExtensions: number;
    calls: number;
    answeredCalls: number;
    chargeCentavos: number;
  }>;

  const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const orderedMonths = [...rawMonths].reverse();
  const monthlyTrend = orderedMonths.map((m, idx) => {
    const [, mm] = m.month.split('-');
    const mIdx = Number(mm) - 1;
    const label = Number.isFinite(mIdx) && mIdx >= 0 && mIdx < 12 ? SHORT_MONTHS[mIdx] : m.month;
    const prev = idx > 0 ? orderedMonths[idx - 1] : null;
    const momPct = prev ? calcDeltaPct(m.activeExtensions, prev.activeExtensions) : null;
    return { ...m, label, momPct };
  });

  // Recent correlated call feed (for live bottom activity strip)
  const rawRecentFeed = db
    .prepare(
      `SELECT lc.id,
              lc.pbx_id as pbxId,
              lc.started_at as startedAt,
              lc.direction,
              lc.destination_type as destinationType,
              lc.calling_party as callingParty,
              lc.called_party as calledParty,
              lc.normalized_number as normalizedNumber,
              lc.extension_number as extensionNumber,
              lc.employee_id as employeeId,
              lc.has_transfer as hasTransfer,
              COALESCE(emp.full_name, 'Unassigned') as employeeName,
              COALESCE(d.name, 'Unassigned') as departmentName,
              COALESCE(tg.name, NULLIF(TRIM(lc.trunk_identifier), ''), 'Internal') as trunkLabel,
              lc.total_duration_sec as durationSec,
              lc.base_cost_centavos as baseCostCentavos,
              lc.subscriber_charge_centavos as subscriberChargeCentavos,
              lc.tax_centavos as taxCentavos,
              lc.outcome,
              lc.billing_status as billingStatus
       FROM logical_calls lc
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       WHERE ${whereSql.replace(/\b(site_id|started_at|department_id)\b/g, 'lc.$1')}
       ORDER BY lc.started_at DESC, lc.id DESC
       LIMIT 12`
    )
    .all(...params) as Array<{
    id: number;
    pbxId: number;
    startedAt: string;
    direction: string;
    destinationType: string;
    callingParty: string;
    calledParty: string;
    normalizedNumber: string | null;
    extensionNumber: string | null;
    employeeId: number | null;
    hasTransfer: number;
    employeeName: string;
    departmentName: string;
    trunkLabel: string;
    durationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    outcome: string;
    billingStatus: string;
  }>;

  const resolvedRecent = batchResolveCallParties(
    rawRecentFeed.map((r) => ({
      id: r.id,
      pbx_id: r.pbxId,
      started_at: r.startedAt,
      direction: r.direction,
      destination_type: r.destinationType,
      calling_party: r.callingParty,
      called_party: r.calledParty,
      extension_number: r.extensionNumber,
      employee_id: r.employeeId,
      employee_name: r.employeeName === 'Unassigned' ? null : r.employeeName,
      has_transfer: r.hasTransfer,
    }))
  );
  const recentFeed = rawRecentFeed.map((r, idx) => {
    const resolved = resolvedRecent[idx];
    return {
      ...r,
      employeeName: resolved?.employee_name || r.employeeName,
      callingPartyDisplay: resolved?.calling_party_display || r.callingParty,
      calledPartyDisplay: resolved?.called_party_display || r.calledParty,
      thirdPartyDisplay: resolved?.third_party_display || null,
      extensionDisplay: resolved?.extension_display || r.extensionNumber,
    };
  });

  res.json({
    kpis,
    byDestination,
    byHour,
    byDay,
    byDepartment,
    deptSpendLimitCentavos,
    trunkGroups,
    topExtensions,
    controllers,
    openQuarantine,
    openAlerts,
    keyMetrics,
    health,
    monthlyTrend,
    recentFeed,
    simulator: getSimulatorStatus(),
  });
});

function formatIsoInTimeZone(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  const zp = getZonedParts(dt, timeZone);
  return `${String(zp.year).padStart(4, '0')}-${String(zp.month).padStart(2, '0')}-${String(zp.day).padStart(2, '0')} ${String(zp.hour).padStart(2, '0')}:${String(zp.minute).padStart(2, '0')}:${String(zp.second).padStart(2, '0')}`;
}

function buildCallsFilterClause(req: express.Request):
  | {
      ok: true;
      baseWhere: string[];
      baseParams: unknown[];
      where: string[];
      params: unknown[];
      sortKey: string;
      sortDir: 'ASC' | 'DESC';
    }
  | { ok: false; status: number; error: string } {
  const baseWhere: string[] = ['1=1'];
  const baseParams: unknown[] = [];

  if (typeof req.query.destinationType === 'string' && req.query.destinationType !== 'ALL') {
    baseWhere.push('lc.destination_type = ?');
    baseParams.push(req.query.destinationType);
  }
  if (typeof req.query.billingStatus === 'string' && req.query.billingStatus !== 'ALL') {
    baseWhere.push('lc.billing_status = ?');
    baseParams.push(req.query.billingStatus);
  }
  if (typeof req.query.outcome === 'string' && req.query.outcome !== 'ALL' && req.query.outcome !== '') {
    if (req.query.outcome === 'NOT_ANSWERED') {
      baseWhere.push("lc.outcome != 'ANSWERED'");
    } else {
      const allowedOutcomes = new Set(['ANSWERED', 'UNANSWERED', 'BUSY', 'FAILED', 'TOLL_DENIED', 'DND']);
      if (!allowedOutcomes.has(req.query.outcome)) {
        return { ok: false, status: 400, error: 'Invalid outcome query parameter' };
      }
      baseWhere.push('lc.outcome = ?');
      baseParams.push(req.query.outcome);
    }
  }
  if (req.query.startDate !== undefined && req.query.startDate !== '') {
    if (!isValidIsoDate(req.query.startDate)) {
      return { ok: false, status: 400, error: 'Invalid startDate query parameter (expected YYYY-MM-DD)' };
    }
    baseWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?');
    baseParams.push(req.query.startDate);
  }
  if (req.query.endDate !== undefined && req.query.endDate !== '') {
    if (!isValidIsoDate(req.query.endDate)) {
      return { ok: false, status: 400, error: 'Invalid endDate query parameter (expected YYYY-MM-DD)' };
    }
    baseWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?');
    baseParams.push(req.query.endDate);
  }
  if (
    typeof req.query.startDate === 'string' &&
    req.query.startDate !== '' &&
    typeof req.query.endDate === 'string' &&
    req.query.endDate !== '' &&
    req.query.startDate > req.query.endDate
  ) {
    return { ok: false, status: 400, error: 'startDate cannot be after endDate' };
  }
  if (req.query.minDur !== undefined && req.query.minDur !== '') {
    if (typeof req.query.minDur !== 'string' || !/^\d+$/.test(req.query.minDur.trim())) {
      return { ok: false, status: 400, error: 'Invalid minDur query parameter' };
    }
    const minDurVal = Number(req.query.minDur.trim());
    if (!Number.isSafeInteger(minDurVal)) {
      return { ok: false, status: 400, error: 'Invalid minDur query parameter' };
    }
    baseWhere.push('lc.total_duration_sec >= ?');
    baseParams.push(minDurVal);
  }
  if (req.query.minCost !== undefined && req.query.minCost !== '') {
    const minCost = parseNonNegativeInt(req.query.minCost);
    if (minCost === null) {
      return { ok: false, status: 400, error: 'Invalid minCost query parameter' };
    }
    if (req.query.minSubtotal === undefined || req.query.minSubtotal === '') {
      baseWhere.push('lc.subscriber_charge_centavos >= ?');
      baseParams.push(minCost);
    }
  }
  if (req.query.minBaseCost !== undefined && req.query.minBaseCost !== '') {
    const val = parseNonNegativeInt(req.query.minBaseCost);
    if (val === null) {
      return { ok: false, status: 400, error: 'Invalid minBaseCost query parameter' };
    }
    baseWhere.push('lc.base_cost_centavos >= ?');
    baseParams.push(val);
  }
  if (req.query.maxBaseCost !== undefined && req.query.maxBaseCost !== '') {
    const val = parseNonNegativeInt(req.query.maxBaseCost);
    if (val === null) {
      return { ok: false, status: 400, error: 'Invalid maxBaseCost query parameter' };
    }
    baseWhere.push('lc.base_cost_centavos <= ?');
    baseParams.push(val);
  }
  if (req.query.minSubtotal !== undefined && req.query.minSubtotal !== '') {
    const val = parseNonNegativeInt(req.query.minSubtotal);
    if (val === null) {
      return { ok: false, status: 400, error: 'Invalid minSubtotal query parameter' };
    }
    baseWhere.push('lc.subscriber_charge_centavos >= ?');
    baseParams.push(val);
  }
  if (req.query.maxSubtotal !== undefined && req.query.maxSubtotal !== '') {
    const val = parseNonNegativeInt(req.query.maxSubtotal);
    if (val === null) {
      return { ok: false, status: 400, error: 'Invalid maxSubtotal query parameter' };
    }
    baseWhere.push('lc.subscriber_charge_centavos <= ?');
    baseParams.push(val);
  }
  if (req.query.minTotalWithTax !== undefined && req.query.minTotalWithTax !== '') {
    const val = parseNonNegativeInt(req.query.minTotalWithTax);
    if (val === null) {
      return { ok: false, status: 400, error: 'Invalid minTotalWithTax query parameter' };
    }
    baseWhere.push('(lc.subscriber_charge_centavos + lc.tax_centavos) >= ?');
    baseParams.push(val);
  }
  if (req.query.maxTotalWithTax !== undefined && req.query.maxTotalWithTax !== '') {
    const val = parseNonNegativeInt(req.query.maxTotalWithTax);
    if (val === null) {
      return { ok: false, status: 400, error: 'Invalid maxTotalWithTax query parameter' };
    }
    baseWhere.push('(lc.subscriber_charge_centavos + lc.tax_centavos) <= ?');
    baseParams.push(val);
  }
  if (req.query.pbxId !== undefined && req.query.pbxId !== '') {
    const pbxId = parsePositiveInt(req.query.pbxId);
    if (!pbxId) {
      return { ok: false, status: 400, error: 'Invalid pbxId query parameter' };
    }
    baseWhere.push('lc.pbx_id = ?');
    baseParams.push(pbxId);
  }
  if (req.query.siteId !== undefined && req.query.siteId !== '') {
    const siteId = parsePositiveInt(req.query.siteId);
    if (!siteId) {
      return { ok: false, status: 400, error: 'Invalid siteId query parameter' };
    }
    baseWhere.push('lc.site_id = ?');
    baseParams.push(siteId);
  }
  if (req.query.departmentId !== undefined && req.query.departmentId !== '' && req.query.departmentId !== 'ALL') {
    if (req.query.departmentId === 'unassigned') {
      baseWhere.push('lc.department_id IS NULL');
    } else {
      const departmentId = parsePositiveInt(req.query.departmentId);
      if (!departmentId) {
        return { ok: false, status: 400, error: 'Invalid departmentId query parameter' };
      }
      baseWhere.push('lc.department_id = ?');
      baseParams.push(departmentId);
    }
  }
  if (req.query.billingPeriodId !== undefined && req.query.billingPeriodId !== '') {
    const billingPeriodId = parsePositiveInt(req.query.billingPeriodId);
    if (!billingPeriodId) {
      return { ok: false, status: 400, error: 'Invalid billingPeriodId query parameter' };
    }
    const periodRow = db
      .prepare('SELECT id, start_date, end_date FROM billing_periods WHERE id = ?')
      .get(billingPeriodId) as { id: number; start_date: string; end_date: string } | undefined;
    if (!periodRow) {
      return { ok: false, status: 404, error: 'Billing period not found.' };
    }
    baseWhere.push(
      '(lc.billing_period_id = ? OR (lc.billing_period_id IS NULL AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?))'
    );
    baseParams.push(periodRow.id, periodRow.start_date, periodRow.end_date);
  }
  if (typeof req.query.trunkKey === 'string' && req.query.trunkKey !== '') {
    const tk = req.query.trunkKey.trim();
    if (tk === 'NONE') {
      baseWhere.push("lc.trunk_group_id IS NULL AND (lc.trunk_identifier IS NULL OR TRIM(lc.trunk_identifier) = '')");
    } else if (tk.startsWith('TG:')) {
      const tgId = parsePositiveInt(tk.slice(3));
      if (!tgId) {
        return { ok: false, status: 400, error: 'Invalid trunkKey query parameter' };
      }
      baseWhere.push('lc.trunk_group_id = ?');
      baseParams.push(tgId);
    } else if (tk.startsWith('ID:')) {
      baseWhere.push("lc.trunk_group_id IS NULL AND UPPER(TRIM(COALESCE(lc.trunk_identifier, ''))) = ?");
      baseParams.push(tk.slice(3).trim().toUpperCase());
    } else {
      return { ok: false, status: 400, error: 'Invalid trunkKey query parameter' };
    }
  } else {
    if (req.query.trunkGroupId !== undefined && req.query.trunkGroupId !== '') {
      const tgId = parsePositiveInt(req.query.trunkGroupId);
      if (!tgId) {
        return { ok: false, status: 400, error: 'Invalid trunkGroupId query parameter' };
      }
      baseWhere.push('lc.trunk_group_id = ?');
      baseParams.push(tgId);
    }
    if (typeof req.query.trunkIdentifier === 'string' && req.query.trunkIdentifier.trim() !== '') {
      baseWhere.push("UPPER(TRIM(COALESCE(lc.trunk_identifier, ''))) = ?");
      baseParams.push(req.query.trunkIdentifier.trim().toUpperCase());
    }
  }
  if (req.query.afterHours === '1' || req.query.afterHours === 'true') {
    baseWhere.push(
      "lc.direction = 'OUTBOUND' AND is_after_hours_tz(lc.started_at, COALESCE((SELECT COALESCE(NULLIF(TRIM(p_tz.timezone), ''), NULLIF(TRIM(s_tz.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila') FROM pbx_systems p_tz LEFT JOIN sites s_tz ON s_tz.id = p_tz.site_id LEFT JOIN enterprises e_tz ON e_tz.id = s_tz.enterprise_id WHERE p_tz.id = lc.pbx_id), 'Asia/Manila')) = 1"
    );
  }

  if (typeof req.query.search === 'string' && req.query.search.trim()) {
    const rawTerm = req.query.search.trim();
    const searchField = typeof req.query.searchField === 'string' ? req.query.searchField : 'any';
    const searchOp = typeof req.query.searchOp === 'string' ? req.query.searchOp : 'contains';

    const matchOp =
      searchOp === 'exact' ? '= ?' : "LIKE ? ESCAPE '\\'";
    const escapedTerm = escapeLikePattern(rawTerm);
    const matchVal =
      searchOp === 'exact'
        ? rawTerm
        : searchOp === 'starts'
          ? `${escapedTerm}%`
          : searchOp === 'ends'
            ? `%${escapedTerm}`
            : `%${escapedTerm}%`;

    const assignedPartyMatchSql = `EXISTS (
      SELECT 1
      FROM extensions ext_s
      JOIN extension_assignments ea_s ON ea_s.extension_id = ext_s.id
      JOIN employees emp_s ON emp_s.id = ea_s.employee_id
      WHERE ext_s.pbx_id = lc.pbx_id
        AND ea_s.effective_from <= COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10))
        AND (ea_s.effective_to IS NULL OR ea_s.effective_to >= COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)))
        AND (ea_s.effective_to IS NULL OR ea_s.effective_to >= ea_s.effective_from)
        AND (
          TRIM(ext_s.extension_number) = TRIM(lc.calling_party)
          OR TRIM(ext_s.extension_number) = TRIM(lc.called_party)
          OR TRIM(ext_s.extension_number) = TRIM(COALESCE(lc.extension_number, ''))
          OR EXISTS (
            SELECT 1 FROM call_legs cl_s
            WHERE cl_s.logical_call_id = lc.id
              AND TRIM(ext_s.extension_number) = TRIM(COALESCE(cl_s.third_party, ''))
          )
        )
        AND (
          emp_s.full_name ${matchOp}
          OR (emp_s.full_name || ' (' || TRIM(ext_s.extension_number) || ')') ${matchOp}
        )
    )`;

    if (searchField === 'ext') {
      baseWhere.push(
        `(COALESCE(lc.extension_number, '') ${matchOp} OR lc.calling_party ${matchOp} OR lc.called_party ${matchOp} OR EXISTS (SELECT 1 FROM call_legs cl_s WHERE cl_s.logical_call_id = lc.id AND COALESCE(cl_s.third_party, '') ${matchOp}))`
      );
      baseParams.push(matchVal, matchVal, matchVal, matchVal);
    } else if (searchField === 'party') {
      baseWhere.push(
        `(lc.called_party ${matchOp} OR COALESCE(lc.dialed_digits, '') ${matchOp} OR COALESCE(lc.normalized_number, '') ${matchOp} OR EXISTS (SELECT 1 FROM call_legs cl_s WHERE cl_s.logical_call_id = lc.id AND COALESCE(cl_s.third_party, '') ${matchOp}) OR ${assignedPartyMatchSql})`
      );
      baseParams.push(matchVal, matchVal, matchVal, matchVal, matchVal, matchVal);
    } else if (searchField === 'emp') {
      baseWhere.push(
        `(COALESCE(emp.full_name, '') ${matchOp} OR (COALESCE(emp.full_name, '') || ' (' || COALESCE(lc.extension_number, '') || ')') ${matchOp} OR ${assignedPartyMatchSql})`
      );
      baseParams.push(matchVal, matchVal, matchVal, matchVal);
    } else if (searchField === 'acct') {
      baseWhere.push(`COALESCE(lc.account_code, '') ${matchOp}`);
      baseParams.push(matchVal);
    } else if (searchField === 'cid') {
      baseWhere.push(`COALESCE(lc.call_identifier, '') ${matchOp}`);
      baseParams.push(matchVal);
    } else {
      baseWhere.push(
        `(lc.calling_party ${matchOp} OR lc.called_party ${matchOp} OR COALESCE(lc.extension_number, '') ${matchOp} OR COALESCE(lc.dialed_digits, '') ${matchOp} OR COALESCE(lc.normalized_number, '') ${matchOp} OR COALESCE(lc.call_identifier, '') ${matchOp} OR COALESCE(lc.account_code, '') ${matchOp} OR COALESCE(emp.full_name, '') ${matchOp} OR EXISTS (SELECT 1 FROM call_legs cl_s WHERE cl_s.logical_call_id = lc.id AND COALESCE(cl_s.third_party, '') ${matchOp}) OR ${assignedPartyMatchSql})`
      );
      baseParams.push(
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal,
        matchVal
      );
    }
  }

  const deptScope = getDepartmentScope(req.user);
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      baseWhere.push('lc.department_id = ?');
      baseParams.push(deptScope.departmentId);
    } else {
      baseWhere.push('1 = 0');
    }
  }

  const where = [...baseWhere];
  const params = [...baseParams];
  if (typeof req.query.direction === 'string' && req.query.direction !== 'ALL') {
    const allowedDirections = new Set(['OUTBOUND', 'INBOUND', 'INTERNAL']);
    if (!allowedDirections.has(req.query.direction)) {
      return { ok: false, status: 400, error: 'Invalid direction query parameter' };
    }
    where.push('lc.direction = ?');
    params.push(req.query.direction);
  }

  const SORT_COLUMN_MAP: Record<string, string> = {
    started_at: 'lc.started_at',
    duration: 'lc.total_duration_sec',
    base_cost: 'lc.base_cost_centavos',
    charge: 'lc.subscriber_charge_centavos',
    tax: 'lc.tax_centavos',
    total_with_tax: '(lc.subscriber_charge_centavos + lc.tax_centavos)',
  };
  const sortKey =
    typeof req.query.sortBy === 'string' && SORT_COLUMN_MAP[req.query.sortBy]
      ? SORT_COLUMN_MAP[req.query.sortBy]
      : 'lc.started_at';
  const sortDir: 'ASC' | 'DESC' = req.query.sortDir === 'asc' ? 'ASC' : 'DESC';

  return { ok: true, baseWhere, baseParams, where, params, sortKey, sortDir };
}

// Call Records & SMDR Inspector
apiRouter.get('/calls', requireAuth, (req, res) => {
  let page = 1;
  if (req.query.page !== undefined && req.query.page !== '') {
    const parsedPage = parsePositiveInt(req.query.page);
    if (!parsedPage) {
      res.status(400).json({ error: 'Invalid page query parameter' });
      return;
    }
    page = parsedPage;
  }
  let limit = 25;
  if (req.query.limit !== undefined && req.query.limit !== '') {
    const parsedLimit = parsePositiveInt(req.query.limit);
    if (!parsedLimit) {
      res.status(400).json({ error: 'Invalid limit query parameter' });
      return;
    }
    limit = Math.min(100, Math.max(10, parsedLimit));
  }
  const offset = (page - 1) * limit;

  const filter = buildCallsFilterClause(req);
  if (!filter.ok) {
    res.status(filter.status).json({ error: filter.error });
    return;
  }
  const { baseWhere, baseParams, where, params, sortKey, sortDir } = filter;

  const baseWhereSql = baseWhere.join(' AND ');
  const directionAggRows = db
    .prepare(
      `SELECT lc.direction as direction,
              COUNT(*) as count,
              COALESCE(SUM(CASE WHEN lc.outcome = 'ANSWERED' THEN 1 ELSE 0 END), 0) as answeredCount,
              COALESCE(SUM(lc.total_duration_sec), 0) as durationSec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as subscriberChargeCentavos,
              COALESCE(SUM(lc.tax_centavos), 0) as taxCentavos
       FROM logical_calls lc LEFT JOIN employees emp ON emp.id = lc.employee_id
       WHERE ${baseWhereSql}
       GROUP BY lc.direction`
    )
    .all(...baseParams) as Array<{
    direction: string;
    count: number;
    answeredCount: number;
    durationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
  }>;

  const emptyBucket = () => ({
    count: 0,
    answeredCount: 0,
    durationSec: 0,
    baseCostCentavos: 0,
    subscriberChargeCentavos: 0,
    taxCentavos: 0,
  });
  const directionSummary = {
    ALL: emptyBucket(),
    OUTBOUND: emptyBucket(),
    INBOUND: emptyBucket(),
    INTERNAL: emptyBucket(),
  };
  for (const row of directionAggRows) {
    const bucket = {
      count: Number(row.count ?? 0),
      answeredCount: Number(row.answeredCount ?? 0),
      durationSec: Number(row.durationSec ?? 0),
      baseCostCentavos: Number(row.baseCostCentavos ?? 0),
      subscriberChargeCentavos: Number(row.subscriberChargeCentavos ?? 0),
      taxCentavos: Number(row.taxCentavos ?? 0),
    };
    directionSummary.ALL.count += bucket.count;
    directionSummary.ALL.answeredCount += bucket.answeredCount;
    directionSummary.ALL.durationSec += bucket.durationSec;
    directionSummary.ALL.baseCostCentavos += bucket.baseCostCentavos;
    directionSummary.ALL.subscriberChargeCentavos += bucket.subscriberChargeCentavos;
    directionSummary.ALL.taxCentavos += bucket.taxCentavos;
    if (row.direction === 'OUTBOUND' || row.direction === 'INBOUND' || row.direction === 'INTERNAL') {
      directionSummary[row.direction] = bucket;
    }
  }

  const whereSql = where.join(' AND ');
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM logical_calls lc LEFT JOIN employees emp ON emp.id = lc.employee_id WHERE ${whereSql}`
      )
      .get(...params) as { cnt: number }
  ).cnt;

  const rawItems = db
    .prepare(
      `SELECT lc.*, p.name as pbx_name, s.name as site_name,
              COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila') as pbx_timezone,
              emp.full_name as employee_name, d.name as department_name,
              tg.name as trunk_group_name, tg.group_code as trunk_group_code,
              ac.description as account_code_description, ac.billable as account_code_billable,
              (SELECT tp.name FROM call_charges ch LEFT JOIN tariff_plans tp ON tp.id = ch.tariff_plan_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as tariff_plan_name,
              (SELECT rv.version_name FROM call_charges ch LEFT JOIN rate_versions rv ON rv.id = ch.rate_version_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as rate_version_name,
              (SELECT rv.effective_from FROM call_charges ch LEFT JOIN rate_versions rv ON rv.id = ch.rate_version_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as rate_version_effective_from,
              (SELECT COALESCE(dp.rate_name, json_extract(ch.trace_json, '$.matchedRateName')) FROM call_charges ch LEFT JOIN digit_patterns dp ON dp.id = ch.digit_pattern_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as matched_rule_name,
              (SELECT COALESCE(dp.pattern, json_extract(ch.trace_json, '$.matchedPattern')) FROM call_charges ch LEFT JOIN digit_patterns dp ON dp.id = ch.digit_pattern_id WHERE ch.logical_call_id = lc.id ORDER BY ch.id DESC LIMIT 1) as matched_pattern
       FROM logical_calls lc
       LEFT JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       LEFT JOIN account_codes ac ON LOWER(TRIM(ac.code)) = LOWER(TRIM(lc.account_code))
       WHERE ${whereSql}
       ORDER BY ${sortKey} ${sortDir}, lc.id ${sortDir}
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as ResolvableCallInput[];

  const items = batchResolveCallParties(rawItems);

  res.json({
    items,
    total,
    page,
    limit,
    directionCounts: {
      ALL: directionSummary.ALL.count,
      OUTBOUND: directionSummary.OUTBOUND.count,
      INBOUND: directionSummary.INBOUND.count,
      INTERNAL: directionSummary.INTERNAL.count,
    },
    directionSummary,
  });
});

apiRouter.get('/calls/export', requireAuth, (req, res) => {
  const filter = buildCallsFilterClause(req);
  if (!filter.ok) {
    res.status(filter.status).json({ error: filter.error });
    return;
  }
  const { where, params, sortKey, sortDir } = filter;
  const whereSql = where.join(' AND ');
  const fileName = `call-records-${utcIsoToLocalDate(new Date(), getEnterpriseDefaultTimeZone())}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  // UTF-8 BOM so Excel renders ₱ and accented names cleanly
  res.write('\uFEFF');

  const header = [
    'Started (Local)',
    'Time Zone',
    'Direction',
    'Destination Type',
    'Calling Party',
    'Called Party',
    'Dialed Digits',
    'Extension',
    'Employee',
    'Department',
    'Site',
    'PBX Controller',
    'Duration (sec)',
    'Outcome',
    'Billing Status',
    'Base Cost (PHP)',
    'Internal Charge (PHP)',
    'VAT (PHP)',
    'Total incl. VAT (PHP)',
    'Account Code',
    'Call Identifier',
  ];
  res.write(header.map(escapeCsvCell).join(',') + '\n');

  const stmt = db.prepare(
    `SELECT lc.id, lc.pbx_id, lc.started_at, lc.local_business_date, lc.direction, lc.destination_type,
            lc.calling_party, lc.called_party, lc.dialed_digits, lc.normalized_number, lc.extension_number,
            lc.employee_id, emp.full_name as employee_name, d.name as department_name,
            s.name as site_name, p.name as pbx_name,
            COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila') as pbx_timezone,
            lc.total_duration_sec, lc.outcome, lc.billing_status,
            lc.base_cost_centavos, lc.subscriber_charge_centavos, lc.tax_centavos,
            lc.account_code, lc.call_identifier, lc.has_transfer
     FROM logical_calls lc
     LEFT JOIN pbx_systems p ON p.id = lc.pbx_id
     LEFT JOIN sites s ON s.id = lc.site_id
     LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
     LEFT JOIN employees emp ON emp.id = lc.employee_id
     LEFT JOIN departments d ON d.id = lc.department_id
     WHERE ${whereSql}
     ORDER BY ${sortKey} ${sortDir}, lc.id ${sortDir}`
  );

  let aborted = false;
  const onClose = () => {
    if (!res.writableEnded) {
      aborted = true;
    }
  };
  res.on('close', onClose);

  let rowCount = 0;
  let exportFailed = false;
  let batch: Array<
    ResolvableCallInput & {
      pbx_name: string;
      site_name: string;
      pbx_timezone: string;
      dialed_digits: string | null;
      normalized_number: string | null;
      department_name: string | null;
      total_duration_sec: number;
      outcome: string;
      billing_status: string;
      base_cost_centavos: number;
      subscriber_charge_centavos: number;
      tax_centavos: number;
      account_code: string | null;
      call_identifier: string | null;
    }
  > = [];

  const flushBatch = () => {
    if (aborted || res.destroyed || batch.length === 0) {
      batch = [];
      return;
    }
    const resolved = batchResolveCallParties(batch);
    const lines: string[] = [];
    for (const c of resolved) {
      const tz = c.pbx_timezone || getEnterpriseDefaultTimeZone();
      const base = (Number(c.base_cost_centavos ?? 0) / 100).toFixed(2);
      const sub = (Number(c.subscriber_charge_centavos ?? 0) / 100).toFixed(2);
      const tax = (Number(c.tax_centavos ?? 0) / 100).toFixed(2);
      const totalWithTax = ((Number(c.subscriber_charge_centavos ?? 0) + Number(c.tax_centavos ?? 0)) / 100).toFixed(2);
      lines.push(
        [
          formatIsoInTimeZone(c.started_at, tz),
          tz,
          c.direction ?? '',
          c.destination_type ?? '',
          c.calling_party_display || c.calling_party,
          c.normalized_number || c.dialed_digits || c.called_party_display || c.called_party,
          c.dialed_digits ?? '',
          c.extension_display || c.extension_number || '',
          c.employee_name ?? '',
          c.department_name ?? '',
          c.site_name ?? '',
          c.pbx_name ?? '',
          String(c.total_duration_sec ?? 0),
          c.outcome ?? '',
          c.billing_status ?? '',
          base,
          sub,
          tax,
          totalWithTax,
          c.account_code ?? '',
          c.call_identifier ?? '',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    res.write(lines.join('\n') + '\n');
    batch = [];
  };

  try {
    for (const row of stmt.iterate(...params)) {
      if (aborted || res.destroyed) break;
      batch.push(row as (typeof batch)[number]);
      rowCount++;
      if (batch.length >= 250) {
        flushBatch();
      }
    }
    if (!aborted && !res.destroyed) {
      flushBatch();
      res.end();
    }
  } catch (err) {
    exportFailed = true;
    console.error('[Calls Export] Streaming CSV export failed:', err);
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } finally {
    res.off('close', onClose);
  }

  const suffix = exportFailed ? ' (interrupted by server error)' : aborted ? ' (client disconnected early)' : '';
  logAudit(
    req.user!.username,
    'EXPORT_CALLS_CSV',
    'logical_calls',
    'filtered',
    `Exported ${rowCount} call record(s) to CSV${suffix}`
  );
});

apiRouter.get('/calls/exceptions', requireAuth, (req, res) => {
  const view = typeof req.query.view === 'string' ? req.query.view : 'unknown_extensions';
  if (
    view !== 'unknown_extensions' &&
    view !== 'unknown_trunks' &&
    view !== 'unknown_account_codes' &&
    view !== 'zero_usage'
  ) {
    res.status(400).json({
      error: 'Invalid view query parameter (expected unknown_extensions, unknown_trunks, unknown_account_codes, or zero_usage).',
    });
    return;
  }

  let page = 1;
  if (req.query.page !== undefined && req.query.page !== '') {
    const parsedPage = parsePositiveInt(req.query.page);
    if (!parsedPage) {
      res.status(400).json({ error: 'Invalid page query parameter' });
      return;
    }
    page = parsedPage;
  }
  let limit = 25;
  if (req.query.limit !== undefined && req.query.limit !== '') {
    const parsedLimit = parsePositiveInt(req.query.limit);
    if (!parsedLimit) {
      res.status(400).json({ error: 'Invalid limit query parameter' });
      return;
    }
    limit = Math.min(100, Math.max(10, parsedLimit));
  }
  const offset = (page - 1) * limit;

  let siteId: number | null = null;
  if (req.query.siteId !== undefined && req.query.siteId !== '') {
    siteId = parsePositiveInt(req.query.siteId);
    if (!siteId) {
      res.status(400).json({ error: 'Invalid siteId query parameter' });
      return;
    }
  }
  if (req.query.startDate !== undefined && req.query.startDate !== '' && !isValidIsoDate(req.query.startDate)) {
    res.status(400).json({ error: 'Invalid startDate query parameter (expected YYYY-MM-DD)' });
    return;
  }
  if (req.query.endDate !== undefined && req.query.endDate !== '' && !isValidIsoDate(req.query.endDate)) {
    res.status(400).json({ error: 'Invalid endDate query parameter (expected YYYY-MM-DD)' });
    return;
  }
  const startDate = typeof req.query.startDate === 'string' && req.query.startDate ? req.query.startDate : '';
  const endDate = typeof req.query.endDate === 'string' && req.query.endDate ? req.query.endDate : '';
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const deptScope = getDepartmentScope(req.user);

  const callExtExpr =
    "TRIM(COALESCE(NULLIF(TRIM(lc.extension_number), ''), CASE WHEN lc.direction = 'INBOUND' THEN lc.called_party ELSE lc.calling_party END, ''))";

  if (view === 'unknown_extensions') {
    const exceptionType = typeof req.query.exceptionType === 'string' ? req.query.exceptionType : 'ALL';
    if (!['ALL', 'missing_directory', 'unassigned_on_date'].includes(exceptionType)) {
      res.status(400).json({ error: 'Invalid exceptionType query parameter' });
      return;
    }

    const baseWhere: string[] = [
      `${callExtExpr} != ''`,
      `UPPER(${callExtExpr}) NOT IN ('SYSTEM', 'UNKNOWN')`,
      `${callExtExpr} NOT GLOB '[TtXxCc][0-9]*'`,
    ];
    const baseParams: unknown[] = [];

    if (siteId) {
      baseWhere.push('lc.site_id = ?');
      baseParams.push(siteId);
    }
    if (startDate) {
      baseWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?');
      baseParams.push(startDate);
    }
    if (endDate) {
      baseWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?');
      baseParams.push(endDate);
    }
    if (search) {
      const q = `%${escapeLikePattern(search)}%`;
      baseWhere.push(
        `(${callExtExpr} LIKE ? ESCAPE '\\' OR lc.calling_party LIKE ? ESCAPE '\\' OR lc.called_party LIKE ? ESCAPE '\\' OR COALESCE(lc.dialed_digits, '') LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\')`
      );
      baseParams.push(q, q, q, q, q);
    }
    if (deptScope.scoped) {
      if (deptScope.departmentId) {
        baseWhere.push('lc.department_id = ?');
        baseParams.push(deptScope.departmentId);
      } else {
        baseWhere.push('1 = 0');
      }
    }

    const missingDirCond = `NOT EXISTS (SELECT 1 FROM extensions ext WHERE ext.pbx_id = lc.pbx_id AND TRIM(ext.extension_number) = ${callExtExpr})`;
    const unassignedOnDateCond = `EXISTS (SELECT 1 FROM extensions ext WHERE ext.pbx_id = lc.pbx_id AND TRIM(ext.extension_number) = ${callExtExpr}) AND NOT EXISTS (SELECT 1 FROM extensions ext JOIN extension_assignments ea ON ea.extension_id = ext.id WHERE ext.pbx_id = lc.pbx_id AND TRIM(ext.extension_number) = ${callExtExpr} AND ea.effective_from <= COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) AND (ea.effective_to IS NULL OR ea.effective_to >= COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10))) AND (ea.effective_to IS NULL OR ea.effective_to >= ea.effective_from))`;

    const allUnknownCond = `(${missingDirCond} OR (${unassignedOnDateCond}))`;
    const baseWhereSql = [...baseWhere, allUnknownCond].join(' AND ');

    const aggRow = db
      .prepare(
        `SELECT COUNT(*) as totalCalls,
                COALESCE(SUM(CASE WHEN ${missingDirCond} THEN 1 ELSE 0 END), 0) as missingDirectoryCalls,
                COALESCE(SUM(CASE WHEN ${missingDirCond} THEN 0 ELSE 1 END), 0) as unassignedOnDateCalls,
                COUNT(DISTINCT lc.pbx_id || ':' || ${callExtExpr}) as distinctExtensions
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         WHERE ${baseWhereSql}`
      )
      .get(...baseParams) as {
      totalCalls: number;
      missingDirectoryCalls: number;
      unassignedOnDateCalls: number;
      distinctExtensions: number;
    };

    const filterCond =
      exceptionType === 'missing_directory'
        ? missingDirCond
        : exceptionType === 'unassigned_on_date'
          ? unassignedOnDateCond
          : allUnknownCond;
    const whereSql = [...baseWhere, filterCond].join(' AND ');

    const total = (
      db
        .prepare(
          `SELECT COUNT(*) as cnt
           FROM logical_calls lc
           JOIN pbx_systems p ON p.id = lc.pbx_id
           WHERE ${whereSql}`
        )
        .get(...baseParams) as { cnt: number }
    ).cnt;

    const summaryByExtension = db
      .prepare(
        `SELECT lc.pbx_id as pbxId,
                p.name as pbxName,
                s.name as siteName,
                ${callExtExpr} as extensionNumber,
                CASE WHEN ${missingDirCond} THEN 'missing_directory' ELSE 'unassigned_on_date' END as exceptionCode,
                CASE WHEN ${missingDirCond} THEN 'Missing from directory' ELSE 'No active assignment on call date' END as exceptionReason,
                (SELECT ext.label FROM extensions ext WHERE ext.pbx_id = lc.pbx_id AND TRIM(ext.extension_number) = ${callExtExpr} LIMIT 1) as directoryLabel,
                COUNT(*) as callCount,
                COALESCE(SUM(lc.total_duration_sec), 0) as totalDurationSec,
                COALESCE(SUM(lc.subscriber_charge_centavos), 0) as subscriberChargeCentavos,
                MAX(lc.started_at) as lastSeenAt
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN sites s ON s.id = lc.site_id
         WHERE ${whereSql}
         GROUP BY lc.pbx_id, ${callExtExpr}, exceptionCode
         ORDER BY callCount DESC, lastSeenAt DESC
         LIMIT 50`
      )
      .all(...baseParams);

    const rawItems = db
      .prepare(
        `SELECT lc.*, p.name as pbx_name, s.name as site_name,
                emp.full_name as employee_name, d.name as department_name,
                tg.name as trunk_group_name, tg.group_code as trunk_group_code,
                ${callExtExpr} as resolved_extension,
                CASE WHEN ${missingDirCond} THEN 'missing_directory' ELSE 'unassigned_on_date' END as exception_code,
                CASE WHEN ${missingDirCond} THEN 'Missing from directory' ELSE 'No active assignment on call date' END as exception_reason,
                (SELECT ext.label FROM extensions ext WHERE ext.pbx_id = lc.pbx_id AND TRIM(ext.extension_number) = ${callExtExpr} LIMIT 1) as directory_label,
                (SELECT e2.full_name || ' (' || ea2.effective_from || ' to ' || COALESCE(ea2.effective_to, 'present') || ')'
                 FROM extensions ext2
                 JOIN extension_assignments ea2 ON ea2.extension_id = ext2.id
                 JOIN employees e2 ON e2.id = ea2.employee_id
                 WHERE ext2.pbx_id = lc.pbx_id AND TRIM(ext2.extension_number) = ${callExtExpr}
                 ORDER BY ea2.effective_from DESC LIMIT 1) as nearest_assignment
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN sites s ON s.id = lc.site_id
         LEFT JOIN employees emp ON emp.id = lc.employee_id
         LEFT JOIN departments d ON d.id = lc.department_id
         LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
         WHERE ${whereSql}
         ORDER BY lc.started_at DESC, lc.id DESC
         LIMIT ? OFFSET ?`
      )
      .all(...baseParams, limit, offset) as ResolvableCallInput[];

    const items = batchResolveCallParties(rawItems);

    const statusFilter = typeof req.query.statusFilter === 'string' ? req.query.statusFilter : 'active';
    const regWhere: string[] = ['1=1'];
    const regParams: unknown[] = [];
    if (statusFilter === 'active') {
      regWhere.push("ue.assignment_status = 'unassigned'");
    } else if (statusFilter === 'resolved') {
      regWhere.push("ue.assignment_status = 'resolved'");
    }
    if (siteId) {
      regWhere.push('p.site_id = ?');
      regParams.push(siteId);
    }
    if (search) {
      const q = `%${escapeLikePattern(search)}%`;
      regWhere.push(
        `(ue.extension_number LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\' OR COALESCE(emp.full_name, '') LIKE ? ESCAPE '\\')`
      );
      regParams.push(q, q, q, q);
    }
    const callExtSubExpr = callExtExpr.replace(/lc\./g, 'lc_u.');
    if (deptScope.scoped) {
      if (deptScope.departmentId) {
        regWhere.push(
          `EXISTS (SELECT 1 FROM logical_calls lc_u WHERE lc_u.pbx_id = ue.pbx_id AND ${callExtSubExpr} = TRIM(ue.extension_number) AND lc_u.department_id = ?)`
        );
        regParams.push(deptScope.departmentId);
      } else {
        regWhere.push('1 = 0');
      }
    }

    const registry = db
      .prepare(
        `SELECT ue.id,
                ue.pbx_id as pbxId,
                p.name as pbxName,
                p.site_id as siteId,
                s.name as siteName,
                ue.extension_number as extensionNumber,
                ue.first_seen_at as firstSeenAt,
                ue.last_seen_at as lastSeenAt,
                ue.total_call_count as totalCallCount,
                ue.assignment_status as assignmentStatus,
                CASE
                  WHEN ext.id IS NULL THEN 'missing_directory'
                  ELSE 'unassigned'
                END as exceptionCode,
                CASE
                  WHEN ue.assignment_status = 'resolved' THEN 'Resolved (' || COALESCE(emp.full_name, 'Assigned') || ')'
                  WHEN ext.id IS NULL THEN 'Missing from directory'
                  ELSE 'Unassigned in directory'
                END as exceptionReason,
                ext.id as directoryExtensionId,
                ext.label as directoryLabel,
                ue.resolved_extension_id as resolvedExtensionId,
                ue.resolved_employee_id as resolvedEmployeeId,
                emp.full_name as resolvedEmployeeName,
                ue.resolved_at as resolvedAt
         FROM unknown_extensions ue
         JOIN pbx_systems p ON p.id = ue.pbx_id
         JOIN sites s ON s.id = p.site_id
         LEFT JOIN extensions ext ON ext.pbx_id = ue.pbx_id AND TRIM(ext.extension_number) = TRIM(ue.extension_number)
         LEFT JOIN employees emp ON emp.id = ue.resolved_employee_id
         WHERE ${regWhere.join(' AND ')}
         ORDER BY CASE WHEN ue.assignment_status = 'unassigned' THEN 0 ELSE 1 END, ue.total_call_count DESC, ue.last_seen_at DESC
         LIMIT 100`
      )
      .all(...regParams);

    const regCountWhere: string[] = ['1=1'];
    const regCountParams: unknown[] = [];
    if (siteId) {
      regCountWhere.push('p.site_id = ?');
      regCountParams.push(siteId);
    }
    if (deptScope.scoped) {
      if (deptScope.departmentId) {
        regCountWhere.push(
          `EXISTS (SELECT 1 FROM logical_calls lc_u WHERE lc_u.pbx_id = ue.pbx_id AND ${callExtSubExpr} = TRIM(ue.extension_number) AND lc_u.department_id = ?)`
        );
        regCountParams.push(deptScope.departmentId);
      } else {
        regCountWhere.push('1 = 0');
      }
    }

    const regCounts = db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN ue.assignment_status = 'unassigned' THEN 1 ELSE 0 END), 0) as unassignedCount,
                COALESCE(SUM(CASE WHEN ue.assignment_status = 'resolved' THEN 1 ELSE 0 END), 0) as resolvedCount,
                COALESCE(SUM(CASE WHEN ue.assignment_status = 'unassigned' THEN ue.total_call_count ELSE 0 END), 0) as activeCallCount
         FROM unknown_extensions ue
         JOIN pbx_systems p ON p.id = ue.pbx_id
         WHERE ${regCountWhere.join(' AND ')}`
      )
      .get(...regCountParams) as {
      unassignedCount: number;
      resolvedCount: number;
      activeCallCount: number;
    };

    res.json({
      view: 'unknown_extensions',
      summary: {
        totalCalls: Number(aggRow?.totalCalls ?? 0),
        missingDirectoryCalls: Number(aggRow?.missingDirectoryCalls ?? 0),
        unassignedOnDateCalls: Number(aggRow?.unassignedOnDateCalls ?? 0),
        distinctExtensions: Math.max(Number(aggRow?.distinctExtensions ?? 0), Number(regCounts?.unassignedCount ?? 0)),
      },
      registrySummary: {
        unassignedCount: Number(regCounts?.unassignedCount ?? 0),
        resolvedCount: Number(regCounts?.resolvedCount ?? 0),
        activeCallCount: Number(regCounts?.activeCallCount ?? 0),
      },
      registry,
      summaryByExtension,
      items,
      total,
      page,
      limit,
    });
    return;
  }

  if (view === 'unknown_trunks') {
    const trunkWhere: string[] = [
      "TRIM(COALESCE(lc.trunk_identifier, '')) != ''",
      "NOT EXISTS (SELECT 1 FROM trunks t WHERE t.pbx_id = lc.pbx_id AND UPPER(TRIM(t.trunk_identifier)) = UPPER(TRIM(lc.trunk_identifier)))",
    ];
    const trunkParams: unknown[] = [];

    if (siteId) {
      trunkWhere.push('lc.site_id = ?');
      trunkParams.push(siteId);
    }
    if (startDate) {
      trunkWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?');
      trunkParams.push(startDate);
    }
    if (endDate) {
      trunkWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?');
      trunkParams.push(endDate);
    }
    if (search) {
      const q = `%${escapeLikePattern(search)}%`;
      trunkWhere.push(
        "(UPPER(TRIM(lc.trunk_identifier)) LIKE ? ESCAPE '\\' OR p.name LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')"
      );
      trunkParams.push(q, q, q);
    }
    if (deptScope.scoped) {
      if (deptScope.departmentId) {
        trunkWhere.push('lc.department_id = ?');
        trunkParams.push(deptScope.departmentId);
      } else {
        trunkWhere.push('1 = 0');
      }
    }

    const whereSql = trunkWhere.join(' AND ');
    const summaryRow = db
      .prepare(
        `SELECT COUNT(*) as totalCalls,
                COUNT(DISTINCT lc.pbx_id || ':' || UPPER(TRIM(lc.trunk_identifier))) as distinctTrunks,
                COALESCE(SUM(lc.total_duration_sec), 0) as totalDurationSec,
                COALESCE(SUM(lc.subscriber_charge_centavos + lc.tax_centavos), 0) as totalChargeCentavos
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN sites s ON s.id = lc.site_id
         WHERE ${whereSql}`
      )
      .get(...trunkParams) as {
      totalCalls: number;
      distinctTrunks: number;
      totalDurationSec: number;
      totalChargeCentavos: number;
    };

    const items = db
      .prepare(
        `SELECT lc.pbx_id as pbxId,
                p.name as pbxName,
                lc.site_id as siteId,
                s.name as siteName,
                UPPER(TRIM(lc.trunk_identifier)) as trunkIdentifier,
                MIN(lc.started_at) as firstSeenAt,
                MAX(lc.started_at) as lastSeenAt,
                COUNT(*) as totalCallCount,
                COALESCE(SUM(lc.total_duration_sec), 0) as totalDurationSec,
                COALESCE(SUM(lc.subscriber_charge_centavos + lc.tax_centavos), 0) as totalChargeCentavos
         FROM logical_calls lc
         JOIN pbx_systems p ON p.id = lc.pbx_id
         LEFT JOIN sites s ON s.id = lc.site_id
         WHERE ${whereSql}
         GROUP BY lc.pbx_id, UPPER(TRIM(lc.trunk_identifier))
         ORDER BY totalCallCount DESC, lastSeenAt DESC
         LIMIT ? OFFSET ?`
      )
      .all(...trunkParams, limit, offset);

    res.json({
      view: 'unknown_trunks',
      summary: {
        distinctTrunks: Number(summaryRow?.distinctTrunks ?? 0),
        totalCalls: Number(summaryRow?.totalCalls ?? 0),
        totalDurationSec: Number(summaryRow?.totalDurationSec ?? 0),
        totalChargeCentavos: Number(summaryRow?.totalChargeCentavos ?? 0),
      },
      items,
      total: Number(summaryRow?.distinctTrunks ?? 0),
      page,
      limit,
    });
    return;
  }

  if (view === 'unknown_account_codes') {
    const acWhere: string[] = [
      "TRIM(COALESCE(lc.account_code, '')) != ''",
      "NOT EXISTS (SELECT 1 FROM account_codes ac WHERE LOWER(TRIM(ac.code)) = LOWER(TRIM(lc.account_code)))",
    ];
    const acParams: unknown[] = [];

    if (siteId) {
      acWhere.push('lc.site_id = ?');
      acParams.push(siteId);
    }
    if (startDate) {
      acWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?');
      acParams.push(startDate);
    }
    if (endDate) {
      acWhere.push('COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?');
      acParams.push(endDate);
    }
    if (search) {
      const q = `%${escapeLikePattern(search)}%`;
      acWhere.push(
        "(TRIM(lc.account_code) LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')"
      );
      acParams.push(q, q);
    }
    if (deptScope.scoped) {
      if (deptScope.departmentId) {
        acWhere.push('lc.department_id = ?');
        acParams.push(deptScope.departmentId);
      } else {
        acWhere.push('1 = 0');
      }
    }

    const whereSql = acWhere.join(' AND ');
    const summaryRow = db
      .prepare(
        `SELECT COUNT(*) as totalCalls,
                COUNT(DISTINCT LOWER(TRIM(lc.account_code))) as distinctCodes,
                COALESCE(SUM(lc.total_duration_sec), 0) as totalDurationSec,
                COALESCE(SUM(lc.subscriber_charge_centavos + lc.tax_centavos), 0) as totalChargeCentavos
         FROM logical_calls lc
         LEFT JOIN sites s ON s.id = lc.site_id
         WHERE ${whereSql}`
      )
      .get(...acParams) as {
      totalCalls: number;
      distinctCodes: number;
      totalDurationSec: number;
      totalChargeCentavos: number;
    };

    const items = db
      .prepare(
        `SELECT MIN(TRIM(lc.account_code)) as accountCode,
                MIN(lc.started_at) as firstSeenAt,
                MAX(lc.started_at) as lastSeenAt,
                COUNT(*) as totalCallCount,
                COALESCE(SUM(lc.total_duration_sec), 0) as totalDurationSec,
                COALESCE(SUM(lc.subscriber_charge_centavos + lc.tax_centavos), 0) as totalChargeCentavos,
                GROUP_CONCAT(DISTINCT s.name) as siteNames
         FROM logical_calls lc
         LEFT JOIN sites s ON s.id = lc.site_id
         WHERE ${whereSql}
         GROUP BY LOWER(TRIM(lc.account_code))
         ORDER BY totalCallCount DESC, lastSeenAt DESC
         LIMIT ? OFFSET ?`
      )
      .all(...acParams, limit, offset);

    res.json({
      view: 'unknown_account_codes',
      summary: {
        distinctCodes: Number(summaryRow?.distinctCodes ?? 0),
        totalCalls: Number(summaryRow?.totalCalls ?? 0),
        totalDurationSec: Number(summaryRow?.totalDurationSec ?? 0),
        totalChargeCentavos: Number(summaryRow?.totalChargeCentavos ?? 0),
      },
      items,
      total: Number(summaryRow?.distinctCodes ?? 0),
      page,
      limit,
    });
    return;
  }

  // Zero Usage View
  const silenceFilter = typeof req.query.silenceFilter === 'string' ? req.query.silenceFilter : 'ALL';
  if (!['ALL', 'genuine', 'gap'].includes(silenceFilter)) {
    res.status(400).json({ error: 'Invalid silenceFilter query parameter' });
    return;
  }

  const todayIso = utcIsoToLocalDate(new Date(), getDefaultControllerTimeZone());
  let periodStart = startDate;
  let periodEnd = endDate;
  if (!periodStart && !periodEnd) {
    const activePeriod = db
      .prepare(
        "SELECT start_date, end_date FROM billing_periods ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, period_code DESC LIMIT 1"
      )
      .get() as { start_date: string; end_date: string } | undefined;
    if (activePeriod) {
      periodStart = activePeriod.start_date;
      periodEnd = activePeriod.end_date;
    } else {
      const thirtyDaysAgoDate = new Date(`${todayIso}T00:00:00Z`);
      thirtyDaysAgoDate.setUTCDate(thirtyDaysAgoDate.getUTCDate() - 30);
      periodStart = thirtyDaysAgoDate.toISOString().slice(0, 10);
      periodEnd = todayIso;
    }
  } else if (periodStart && !periodEnd) {
    periodEnd = todayIso >= periodStart ? todayIso : periodStart;
  } else if (!periodStart && periodEnd) {
    const d = new Date(`${periodEnd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 30);
    periodStart = d.toISOString().slice(0, 10);
  }

  const periodEndTs = `${periodEnd}T23:59:59Z`;

  // Site & PBX collection-gap assessment over [periodStart, periodEnd]
  const scopedSiteConds: string[] = [];
  const scopedSiteParams: unknown[] = [];
  if (siteId) {
    scopedSiteConds.push('s.id = ?');
    scopedSiteParams.push(siteId);
  }
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      scopedSiteConds.push('s.id = (SELECT d_sc.site_id FROM departments d_sc WHERE d_sc.id = ?)');
      scopedSiteParams.push(deptScope.departmentId);
    } else {
      scopedSiteConds.push('1 = 0');
    }
  }
  const siteWhere = scopedSiteConds.length > 0 ? `WHERE ${scopedSiteConds.join(' AND ')}` : '';
  const siteList = db
    .prepare(`SELECT s.id, s.name, s.site_code FROM sites s ${siteWhere} ORDER BY s.name ASC`)
    .all(...scopedSiteParams) as Array<{ id: number; name: string; site_code: string }>;

  const pbxGapWhere = scopedSiteConds.length > 0
    ? `WHERE ${scopedSiteConds.map((c) => c.replace(/\bs\.id\b/g, 'p.site_id')).join(' AND ')}`
    : '';
  const pbxStats = db
    .prepare(
      `SELECT p.id, p.site_id, p.name, p.status, p.collection_enabled, p.last_record_at, p.records_received, p.error_count,
              (SELECT COUNT(*) FROM logical_calls lc WHERE lc.pbx_id = p.id AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?) as calls_in_period,
              (SELECT COUNT(*) FROM smdr_parse_errors spe WHERE spe.pbx_id = p.id AND spe.resolved = 0) as unresolved_parse_errors,
              (SELECT COUNT(*) FROM pbx_connection_events ev WHERE ev.pbx_id = p.id AND ev.event_type IN ('error', 'disconnected') AND ev.occurred_at >= ? AND ev.occurred_at <= ?) as gap_events_in_period
       FROM pbx_systems p
       ${pbxGapWhere}
       ORDER BY p.id ASC`
    )
    .all(
      periodStart,
      periodEnd,
      periodStart,
      periodEndTs,
      ...scopedSiteParams
    ) as Array<{
    id: number;
    site_id: number;
    name: string;
    status: string;
    collection_enabled: number;
    last_record_at: string | null;
    records_received: number;
    error_count: number;
    calls_in_period: number;
    unresolved_parse_errors: number;
    gap_events_in_period: number;
  }>;

  const pbxGapMap = new Map<number, { hasGap: boolean; reasons: string[] }>();
  const siteGaps = siteList.map((site) => {
    const sitePbxs = pbxStats.filter((p) => p.site_id === site.id);
    const reasons: string[] = [];
    const callsInPeriod = sitePbxs.reduce((sum, p) => sum + Number(p.calls_in_period || 0), 0);
    const connectedPbxCount = sitePbxs.filter((p) => p.status === 'connected').length;
    const enabledPbxCount = sitePbxs.filter((p) => p.collection_enabled === 1).length;
    let lastRecordAt: string | null = null;

    for (const p of sitePbxs) {
      const pReasons: string[] = [];
      if (p.last_record_at && (!lastRecordAt || p.last_record_at > lastRecordAt)) {
        lastRecordAt = p.last_record_at;
      }
      if (p.collection_enabled === 0) {
        pReasons.push(`${p.name}: SMDR collection disabled`);
      }
      if (p.status === 'error') {
        pReasons.push(`${p.name}: collector socket/stream error`);
      }
      if (Number(p.calls_in_period || 0) === 0) {
        if (p.status === 'disconnected') {
          pReasons.push(`${p.name}: disconnected with zero calls captured in period`);
        } else if (!p.last_record_at) {
          pReasons.push(`${p.name}: no SMDR records ever received`);
        } else {
          const trimmedLast = p.last_record_at.trim();
          const lastRecordLocalDate = /^\d{4}-\d{2}-\d{2}$/.test(trimmedLast)
            ? trimmedLast
            : (() => {
                const withT = trimmedLast.includes(' ') ? trimmedLast.replace(' ', 'T') : trimmedLast;
                const normalizedLastIso = /(Z|[+-]\d{2}:?\d{2})$/i.test(withT) ? withT : `${withT}Z`;
                return utcIsoToLocalDate(normalizedLastIso, getControllerTimeZone(p.id));
              })();
          if (lastRecordLocalDate < periodStart) {
            pReasons.push(`${p.name}: stale stream (last record ${lastRecordLocalDate})`);
          }
        }
        if (Number(p.unresolved_parse_errors || 0) > 0) {
          pReasons.push(`${p.name}: ${p.unresolved_parse_errors} unresolved SMDR parse error(s)`);
        }
      }
      if (Number(p.gap_events_in_period || 0) > 0 && Number(p.calls_in_period || 0) === 0) {
        pReasons.push(`${p.name}: collector disconnect/error event logged during period`);
      }
      pbxGapMap.set(p.id, { hasGap: pReasons.length > 0, reasons: pReasons });
      for (const r of pReasons) reasons.push(r);
    }

    if (sitePbxs.length === 0) {
      reasons.push('No PBX collector configured for this site');
    } else if (callsInPeriod === 0 && !reasons.some((r) => r.includes('zero calls') || r.includes('never received'))) {
      reasons.push('Zero SMDR calls collected site-wide in period');
    }

    const uniqueReasons = Array.from(new Set(reasons));
    return {
      siteId: site.id,
      siteName: site.name,
      siteCode: site.site_code,
      pbxCount: sitePbxs.length,
      connectedPbxCount,
      enabledPbxCount,
      callsInPeriod,
      lastRecordAt,
      hasCollectionGap: uniqueReasons.length > 0,
      gapReasons: uniqueReasons,
    };
  });
  const siteGapMap = new Map(siteGaps.map((sg) => [sg.siteId, sg]));

  // Start from assigned-extension inventory overlapping [periodStart, periodEnd]
  const invWhere: string[] = [
    'ea.effective_from <= ?',
    '(ea.effective_to IS NULL OR ea.effective_to >= ?)',
  ];
  const invParams: unknown[] = [periodEnd, periodStart];

  if (siteId) {
    invWhere.push('p.site_id = ?');
    invParams.push(siteId);
  }
  if (req.query.departmentId !== undefined && req.query.departmentId !== '' && req.query.departmentId !== 'ALL') {
    if (req.query.departmentId === 'unassigned') {
      invWhere.push('emp.department_id IS NULL');
    } else {
      const deptId = parsePositiveInt(req.query.departmentId);
      if (!deptId) {
        res.status(400).json({ error: 'Invalid departmentId query parameter' });
        return;
      }
      invWhere.push('emp.department_id = ?');
      invParams.push(deptId);
    }
  }
  if (search) {
    const q = `%${escapeLikePattern(search)}%`;
    invWhere.push(
      `(ext.extension_number LIKE ? ESCAPE '\\' OR COALESCE(ext.label, '') LIKE ? ESCAPE '\\' OR emp.full_name LIKE ? ESCAPE '\\' OR COALESCE(d.name, '') LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')`
    );
    invParams.push(q, q, q, q, q);
  }
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      invWhere.push('emp.department_id = ?');
      invParams.push(deptScope.departmentId);
    } else {
      invWhere.push('1 = 0');
    }
  }

  const invWhereSql = invWhere.join(' AND ');
  const inventoryRows = db
    .prepare(
      `SELECT ext.id as extensionId,
              ext.pbx_id as pbxId,
              p.name as pbxName,
              p.site_id as siteId,
              s.name as siteName,
              s.site_code as siteCode,
              ext.extension_number as extensionNumber,
              ext.label as extensionLabel,
              ext.extension_type as extensionType,
              emp.id as employeeId,
              emp.employee_code as employeeCode,
              emp.full_name as employeeName,
              emp.department_id as departmentId,
              COALESCE(d.name, 'Unassigned') as departmentName,
              ea.effective_from as effectiveFrom,
              ea.effective_to as effectiveTo,
              (SELECT COUNT(*) FROM logical_calls lc
               WHERE lc.pbx_id = ext.pbx_id
                 AND ${callExtExpr} = TRIM(ext.extension_number)
                 AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?
                 AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?) as callsInPeriod,
              (SELECT MAX(lc.started_at) FROM logical_calls lc
               WHERE lc.pbx_id = ext.pbx_id
                 AND ${callExtExpr} = TRIM(ext.extension_number)) as lastCallAt
       FROM extensions ext
       JOIN pbx_systems p ON p.id = ext.pbx_id
       JOIN sites s ON s.id = p.site_id
       JOIN extension_assignments ea ON ea.extension_id = ext.id
       JOIN employees emp ON emp.id = ea.employee_id
       LEFT JOIN departments d ON d.id = emp.department_id
       WHERE ${invWhereSql}
       ORDER BY ext.id ASC, ea.effective_from DESC`
    )
    .all(periodStart, periodEnd, ...invParams) as Array<{
    extensionId: number;
    pbxId: number;
    pbxName: string;
    siteId: number;
    siteName: string;
    siteCode: string;
    extensionNumber: string;
    extensionLabel: string | null;
    extensionType: string;
    employeeId: number;
    employeeCode: string;
    employeeName: string;
    departmentId: number | null;
    departmentName: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    callsInPeriod: number;
    lastCallAt: string | null;
  }>;

  // Deduplicate per extension (prefer latest effective assignment in period)
  const dedupedInventory: typeof inventoryRows = [];
  const seenExtIds = new Set<number>();
  for (const r of inventoryRows) {
    if (seenExtIds.has(r.extensionId)) continue;
    seenExtIds.add(r.extensionId);
    dedupedInventory.push(r);
  }

  const allZeroUsage = dedupedInventory
    .filter((r) => Number(r.callsInPeriod || 0) === 0)
    .map((r) => {
      const siteGap = siteGapMap.get(r.siteId);
      const pbxGap = pbxGapMap.get(r.pbxId);
      const gapReasons = Array.from(
        new Set([...(pbxGap?.reasons ?? []), ...(siteGap?.gapReasons ?? [])])
      );
      const hasCollectionGap = Boolean(pbxGap?.hasGap || siteGap?.hasCollectionGap);
      return {
        ...r,
        hasCollectionGap,
        silenceClassification: hasCollectionGap ? ('collection_gap' as const) : ('genuine_zero_usage' as const),
        collectionGapReasons: gapReasons,
      };
    });

  const genuineZeroUsageCount = allZeroUsage.filter((r) => !r.hasCollectionGap).length;
  const collectionGapCount = allZeroUsage.filter((r) => r.hasCollectionGap).length;

  const filteredZeroUsage =
    silenceFilter === 'genuine'
      ? allZeroUsage.filter((r) => !r.hasCollectionGap)
      : silenceFilter === 'gap'
        ? allZeroUsage.filter((r) => r.hasCollectionGap)
        : allZeroUsage;

  const total = filteredZeroUsage.length;
  const pagedItems = filteredZeroUsage.slice(offset, offset + limit);

  res.json({
    view: 'zero_usage',
    periodStart,
    periodEnd,
    summary: {
      totalAssignedInventory: dedupedInventory.length,
      zeroUsageCount: allZeroUsage.length,
      genuineZeroUsageCount,
      collectionGapCount,
      sitesWithGapsCount: siteGaps.filter((s) => s.hasCollectionGap).length,
    },
    siteGaps,
    items: pagedItems,
    total,
    page,
    limit,
  });
});

apiRouter.get('/calls/:id', requireAuth, (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid call record ID.' });
    return;
  }
  const call = db
    .prepare(
      `SELECT lc.*, p.name as pbx_name, p.parser_profile, s.name as site_name,
              COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila') as pbx_timezone,
              emp.full_name as employee_name, d.name as department_name, cc.code as cost_center_code,
              tg.name as trunk_group_name, tg.group_code as trunk_group_code,
              ac.description as account_code_description, ac.billable as account_code_billable
       FROM logical_calls lc
       LEFT JOIN pbx_systems p ON p.id = lc.pbx_id
       LEFT JOIN sites s ON s.id = lc.site_id
       LEFT JOIN enterprises e_tz ON e_tz.id = s.enterprise_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN cost_centers cc ON cc.id = lc.cost_center_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       LEFT JOIN account_codes ac ON LOWER(TRIM(ac.code)) = LOWER(TRIM(lc.account_code))
       WHERE lc.id = ?`
    )
    .get(id);

  if (!call) {
    res.status(404).json({ error: 'Call record not found.' });
    return;
  }
  const deptScope = getDepartmentScope(req.user);
  if (
    deptScope.scoped &&
    (!deptScope.departmentId || (call as { department_id: number | null }).department_id !== deptScope.departmentId)
  ) {
    res.status(403).json({ error: 'Insufficient permissions for this call record.' });
    return;
  }

  const rawLegs = db
    .prepare(
      `SELECT cl.*, r.raw_text, r.record_length, r.source_type, r.received_at
       FROM call_legs cl
       JOIN raw_smdr_records r ON r.id = cl.raw_record_id
       WHERE cl.logical_call_id = ?
       ORDER BY cl.started_at ASC, cl.id ASC`
    )
    .all(id) as Array<{
    id: number;
    pbx_id: number;
    started_at: string;
    calling_party: string;
    called_party: string;
    third_party: string | null;
    transfer_flag?: string | null;
    [key: string]: unknown;
  }>;

  const callObj = call as ResolvableCallInput;
  const resolvedCalls = batchResolveCallParties([callObj], new Map([[callObj.id, rawLegs]]));
  const enrichedCall = resolvedCalls[0] ?? callObj;
  const legs = resolveLegParties(rawLegs, {
    extensionNumber: enrichedCall.extension_number ?? null,
    employeeName: enrichedCall.employee_name ?? null,
  });

  const rawCharges = db
    .prepare(
      `SELECT ch.*, tp.name as tariff_plan_name, tp.tax_percent as plan_tax_percent,
              rv.version_name as rate_version_name, rv.effective_from as rate_version_effective_from, rv.note as rate_version_notes,
              dp.rate_name as rule_rate_name, dp.call_type as rule_call_type, dp.pattern as rule_pattern,
              dp.initial_charge_centavos as rule_initial_charge_centavos,
              dp.initial_interval_sec as rule_initial_interval_sec,
              dp.subsequent_charge_centavos as rule_subsequent_charge_centavos,
              dp.subsequent_interval_sec as rule_subsequent_interval_sec,
              dp.subscriber_markup_pct as rule_subscriber_markup_pct,
              dp.min_duration_sec as rule_min_duration_sec,
              dp.connection_fee_centavos as rule_connection_fee_centavos,
              dp.minimum_charge_centavos as rule_minimum_charge_centavos,
              dp.fixed_fee_centavos as rule_fixed_fee_centavos,
              dp.rounding_mode as rule_rounding_mode,
              dp.time_band as rule_time_band,
              dp.tax_percent as rule_tax_percent
       FROM call_charges ch
       LEFT JOIN tariff_plans tp ON tp.id = ch.tariff_plan_id
       LEFT JOIN rate_versions rv ON rv.id = ch.rate_version_id
       LEFT JOIN digit_patterns dp ON dp.id = ch.digit_pattern_id
       WHERE ch.logical_call_id = ?
       ORDER BY ch.id DESC`
    )
    .all(id) as Array<Record<string, unknown>>;

  const callDur = Number((call as { billable_duration_sec?: number; total_duration_sec?: number }).billable_duration_sec ?? (call as { total_duration_sec?: number }).total_duration_sec ?? 0);

  const charges = rawCharges.map((ch) => {
    let parsedTrace: Record<string, unknown> = {};
    try {
      parsedTrace = typeof ch.trace_json === 'string' ? JSON.parse(ch.trace_json) : {};
    } catch {
      parsedTrace = {};
    }
    const hasRule = Boolean(ch.digit_pattern_id && ch.rule_rate_name);
    const recomputed = hasRule
      ? calculateChargeFromRule({
          durationSec: Number(parsedTrace.durationSec ?? callDur),
          initialChargeCentavos: Number(ch.rule_initial_charge_centavos ?? 0),
          initialIntervalSec: Number(ch.rule_initial_interval_sec ?? 60),
          subsequentChargeCentavos: Number(ch.rule_subsequent_charge_centavos ?? 0),
          subsequentIntervalSec: Number(ch.rule_subsequent_interval_sec ?? 60),
          connectionFeeCentavos: Number(ch.rule_connection_fee_centavos ?? 0),
          subscriberMarkupPct: Number(ch.rule_subscriber_markup_pct ?? 0),
          roundingMode: ch.rule_rounding_mode === 'proportional' ? 'proportional' : 'ceil',
          taxPercent: Number(ch.rule_tax_percent ?? parsedTrace.taxPercent ?? 12),
          minDurationSec: Number(ch.rule_min_duration_sec ?? 1),
          minimumChargeCentavos: Number(ch.rule_minimum_charge_centavos ?? 0),
          fixedFeeCentavos: Number(ch.rule_fixed_fee_centavos ?? 0),
        })
      : null;

    const enrichedTrace = {
      ...parsedTrace,
      matchedRateName: parsedTrace.matchedRateName ?? ch.rule_rate_name ?? null,
      matchedPattern: parsedTrace.matchedPattern ?? ch.rule_pattern ?? null,
      matchedCallType: parsedTrace.matchedCallType ?? ch.rule_call_type ?? null,
      initialIntervalSec: parsedTrace.initialIntervalSec ?? (hasRule ? Number(ch.rule_initial_interval_sec) : undefined),
      subsequentIntervalSec: parsedTrace.subsequentIntervalSec ?? (hasRule ? Number(ch.rule_subsequent_interval_sec) : undefined),
      roundingMode: parsedTrace.roundingMode ?? (hasRule ? ch.rule_rounding_mode : undefined),
      subscriberMarkupPct: parsedTrace.subscriberMarkupPct ?? (hasRule ? Number(ch.rule_subscriber_markup_pct) : undefined),
      minimumChargeCentavos: parsedTrace.minimumChargeCentavos ?? (hasRule ? Number(ch.rule_minimum_charge_centavos ?? 0) : 0),
      fixedFeeCentavos: parsedTrace.fixedFeeCentavos ?? recomputed?.fixedFeeCentavos ?? 0,
      markupAmountCentavos:
        parsedTrace.markupAmountCentavos ??
        recomputed?.markupAmountCentavos ??
        Math.max(0, Number(ch.subscriber_charge_centavos ?? 0) - Number(ch.base_cost_centavos ?? 0) - Number(parsedTrace.fixedFeeCentavos ?? 0)),
      traceSteps:
        Array.isArray(parsedTrace.traceSteps) && parsedTrace.traceSteps.length > 0
          ? parsedTrace.traceSteps
          : recomputed?.traceSteps ?? [],
      totalSubscriberWithTaxCentavos:
        Number(parsedTrace.totalSubscriberWithTaxCentavos ?? (Number(ch.subscriber_charge_centavos ?? 0) + Number(ch.tax_centavos ?? 0))),
    };

    return {
      ...ch,
      computed_trace: enrichedTrace,
    };
  });

  res.json({ call: enrichedCall, legs, charges });
});

// Interactive Philippine Dialing Classifier
apiRouter.post('/classification/test', requireAuth, (req, res) => {
  const schema = z.object({
    homeAreaCode: z.string().trim().min(2, 'Home area code must be at least 2 characters.').max(5, 'Home area code must be 5 characters or fewer.'),
    trunkAccessCode: z.string().trim().max(4, 'Trunk access code must be 4 characters or fewer.').default('9'),
    digitInputMode: z.enum(['user', 'smdr']),
    dialedNumber: z.string(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid classification test payload', issues: parsed.error.issues });
    return;
  }
  const areaCodes = db
    .prepare(
      'SELECT country_code as countryCode, area_code as areaCode, area_name as areaName, subscriber_length as subscriberLength, status FROM area_codes'
    )
    .all() as AreaCodeRule[];

  const result = classifyPhilippineNumber({
    homeAreaCode: parsed.data.homeAreaCode,
    trunkAccessCode: parsed.data.trunkAccessCode,
    digitInputMode: parsed.data.digitInputMode,
    dialedNumber: parsed.data.dialedNumber,
    areaCodes,
  });
  res.json(result);
});

apiRouter.post('/classification/batch-test', requireAuth, (req, res) => {
  const DEFAULT_SUPPLIED_CASES: Array<{ homeAreaCode: string; digitInputMode: 'user' | 'smdr'; dialedNumber: string; expected: string }> = [
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '912345678', expected: 'LOCAL' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '982446888', expected: 'LOCAL' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '90284226888', expected: 'LOCAL' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '90321234567', expected: 'NDD' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '90361234567', expected: 'NDD' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '91234567', expected: 'INVALID' },
    { homeAreaCode: '032', digitInputMode: 'user', dialedNumber: '91234567', expected: 'LOCAL' },
    { homeAreaCode: '032', digitInputMode: 'user', dialedNumber: '90321234567', expected: 'LOCAL' },
    { homeAreaCode: '032', digitInputMode: 'user', dialedNumber: '90284226888', expected: 'NDD' },
    { homeAreaCode: '032', digitInputMode: 'user', dialedNumber: '90361234567', expected: 'NDD' },
    { homeAreaCode: '032', digitInputMode: 'user', dialedNumber: '912345678', expected: 'INVALID' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '909989448018', expected: 'MOBILE' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '90012121234567', expected: 'IDD' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '82446888', expected: 'INVALID' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '90998944801', expected: 'INVALID' },
    { homeAreaCode: '02', digitInputMode: 'user', dialedNumber: '90991234567', expected: 'INVALID' },
  ];

  const schema = z.object({
    cases: z
      .array(
        z.object({
          homeAreaCode: z.string().trim().min(2, 'Home area code must be at least 2 characters.').max(5, 'Home area code must be 5 characters or fewer.'),
          digitInputMode: z.enum(['user', 'smdr']).default('user'),
          dialedNumber: z.string(),
          expected: z.string(),
        })
      )
      .max(64)
      .optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid batch classification test payload', issues: parsed.error.issues });
    return;
  }

  const areaCodes = db
    .prepare(
      'SELECT country_code as countryCode, area_code as areaCode, area_name as areaName, subscriber_length as subscriberLength, status FROM area_codes'
    )
    .all() as AreaCodeRule[];

  const inputCases = parsed.data.cases?.length ? parsed.data.cases : DEFAULT_SUPPLIED_CASES;
  const results = inputCases.map((tc) => {
    const out = classifyPhilippineNumber({
      homeAreaCode: tc.homeAreaCode,
      trunkAccessCode: '9',
      digitInputMode: tc.digitInputMode,
      dialedNumber: tc.dialedNumber,
      areaCodes,
    });
    return {
      homeAreaCode: tc.homeAreaCode,
      digitInputMode: tc.digitInputMode,
      dialedNumber: tc.dialedNumber,
      expected: tc.expected,
      actual: out.destinationType,
      pass: out.destinationType === tc.expected,
      normalizedDigits: out.normalizedDigits,
      reason: out.reason,
    };
  });

  res.json({
    passed: results.filter((r) => r.pass).length,
    total: results.length,
    results,
  });
});

// Interactive Costing Simulator & Re-Rating
apiRouter.post('/rating/preview', requireAuth, (req, res) => {
  const schema = z.object({
    durationSec: z.number().min(0).max(86400),
    initialChargePhp: z.number().min(0),
    initialIntervalSec: z.number().int().min(1),
    subsequentChargePhp: z.number().min(0),
    subsequentIntervalSec: z.number().int().min(1),
    connectionFeePhp: z.number().min(0).default(0),
    minimumChargePhp: z.number().min(0).default(0),
    minDurationSec: z.number().int().min(0).default(0),
    subscriberMarkupPct: z.number().min(0).max(500).default(15),
    fixedFeePhp: z.number().min(0).default(0),
    roundingMode: z.enum(['ceil', 'proportional']).default('ceil'),
    taxPercent: z.number().min(0).max(50).default(12),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid rating parameters' });
    return;
  }
  const d = parsed.data;
  const result = calculateChargeFromRule({
    durationSec: d.durationSec,
    initialChargeCentavos: phpToCentavos(d.initialChargePhp),
    initialIntervalSec: d.initialIntervalSec,
    subsequentChargeCentavos: phpToCentavos(d.subsequentChargePhp),
    subsequentIntervalSec: d.subsequentIntervalSec,
    connectionFeeCentavos: phpToCentavos(d.connectionFeePhp),
    minimumChargeCentavos: phpToCentavos(d.minimumChargePhp),
    minDurationSec: d.minDurationSec,
    subscriberMarkupPct: d.subscriberMarkupPct,
    fixedFeeCentavos: phpToCentavos(d.fixedFeePhp),
    roundingMode: d.roundingMode,
    taxPercent: d.taxPercent,
  });
  res.json(result);
});

apiRouter.post('/rating/rerate', requireAuth, requireRole('Billing Administrator', 'System Administrator'), (req, res) => {
  const schema = z.object({
    scope: z.enum(['selected', 'unrated', 'all_open']).optional(),
    callIds: z.array(z.number().int().positive()).max(500).optional(),
    onlyUnrated: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid rerate payload' });
    return;
  }

  const { scope, callIds, onlyUnrated } = parsed.data;
  if (callIds !== undefined && callIds.length === 0) {
    res.status(400).json({ error: 'Call selection cannot be empty. Provide at least one call ID or choose an explicit bulk scope.' });
    return;
  }
  if (scope === 'selected' && (!callIds || callIds.length === 0)) {
    res.status(400).json({ error: 'Selected rerate scope requires at least one call ID.' });
    return;
  }
  if (scope === 'all_open' && (callIds !== undefined || onlyUnrated === true)) {
    res.status(400).json({ error: 'Contradictory payload: all_open scope cannot be combined with callIds or onlyUnrated=true.' });
    return;
  }
  if (scope === 'unrated' && (callIds !== undefined || onlyUnrated === false)) {
    res.status(400).json({ error: 'Contradictory payload: unrated scope cannot be combined with callIds or onlyUnrated=false.' });
    return;
  }
  if (!scope && callIds === undefined && onlyUnrated === undefined) {
    res.status(400).json({ error: 'Explicit scope ("selected", "unrated", or "all_open") or filter is required.' });
    return;
  }

  const dedupedIds = callIds ? Array.from(new Set(callIds)) : undefined;
  const effectiveOnlyUnrated = scope === 'unrated' ? true : Boolean(onlyUnrated);

  let requestedCount = dedupedIds?.length ?? 0;
  let skippedLockedCount = 0;
  let missingCount = 0;

  if (dedupedIds && dedupedIds.length > 0) {
    const ph = dedupedIds.map(() => '?').join(',');
    const foundRows = db
      .prepare(
        `SELECT lc.id,
                CASE WHEN ${OPEN_PERIOD_CALL_PREDICATE} THEN 1 ELSE 0 END as is_open
         FROM logical_calls lc
         LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
         WHERE lc.id IN (${ph})`
      )
      .all(...dedupedIds) as Array<{ id: number; is_open: number }>;
    missingCount = Math.max(0, dedupedIds.length - foundRows.length);
    skippedLockedCount = foundRows.filter((r) => r.is_open === 0).length;
  }

  let callsSql =
    `SELECT lc.id, lc.pbx_id, lc.started_at, lc.local_business_date, lc.direction, lc.destination_type,
            lc.outcome, lc.billable_duration_sec, lc.normalized_number, lc.trunk_identifier,
            lc.trunk_group_id, bp.status as period_status
     FROM logical_calls lc
     LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
     WHERE ${OPEN_PERIOD_CALL_PREDICATE}`;
  const queryParams: unknown[] = [];
  if (effectiveOnlyUnrated) {
    callsSql += " AND lc.billing_status = 'UNRATED'";
  }
  if (dedupedIds && dedupedIds.length > 0) {
    callsSql += ` AND lc.id IN (${dedupedIds.map(() => '?').join(',')})`;
    queryParams.push(...dedupedIds);
  }

  const calls = db.prepare(callsSql).all(...queryParams) as Array<{
    id: number;
    pbx_id: number;
    started_at: string;
    local_business_date: string | null;
    direction: string;
    destination_type: string;
    outcome: string;
    billable_duration_sec: number;
    normalized_number: string | null;
    trunk_identifier: string | null;
    trunk_group_id: number | null;
  }>;
  if (!dedupedIds) {
    requestedCount = calls.length;
  }

  let rerated = 0;
  db.transaction(() => {
    for (const c of calls) {
      const tCtx = resolveTariffContextForCall({
        pbxId: c.pbx_id,
        trunkNumber: c.trunk_identifier,
        trunkGroupId: c.trunk_group_id,
        callStartedAtIso: c.started_at,
        callLocalDate: c.local_business_date,
      });

      if (tCtx.trunkGroupId !== c.trunk_group_id) {
        db.prepare('UPDATE logical_calls SET trunk_group_id = ? WHERE id = ?').run(tCtx.trunkGroupId, c.id);
      }

      if (tCtx.isPrivateTieTrunk) {
        db.prepare(
          "UPDATE logical_calls SET billing_status = 'FREE', base_cost_centavos = 0, subscriber_charge_centavos = 0, tax_centavos = 0 WHERE id = ?"
        ).run(c.id);
        rerated++;
        continue;
      }

      const trace = rateClassifiedCall({
        direction: c.direction,
        destinationType: c.destination_type,
        outcome: c.outcome,
        durationSec: c.billable_duration_sec,
        normalizedDigits: c.normalized_number ?? '',
        patterns: tCtx.patterns,
        localCallsFree: tCtx.localCallsFree,
        missingRateReason: tCtx.missingRateReason,
      });

      db.prepare(
        'UPDATE logical_calls SET billing_status = ?, base_cost_centavos = ?, subscriber_charge_centavos = ?, tax_centavos = ? WHERE id = ?'
      ).run(trace.status, trace.baseSubtotalCentavos, trace.subscriberChargeCentavos, trace.taxCentavos, c.id);

      db.prepare(
        `INSERT INTO call_charges (logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
           base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        c.id,
        tCtx.tariffPlanId,
        tCtx.rateVersionId,
        trace.matchedPatternId,
        trace.baseSubtotalCentavos,
        trace.subscriberChargeCentavos,
        trace.taxCentavos,
        JSON.stringify(trace)
      );
      rerated++;
    }
  })();

  logAudit(
    req.user!.username,
    'RERATE_CALLS',
    'logical_calls',
    null,
    `Scope=${scope ?? (effectiveOnlyUnrated ? 'unrated' : dedupedIds ? 'selected' : 'all_open')}; requested=${requestedCount}, rerated=${rerated}, skippedLocked=${skippedLockedCount}, missing=${missingCount}`
  );
  res.json({ rerated, requestedCount, skippedLockedCount, missingCount });
});

// PBX Systems & Collector Management
apiRouter.get('/pbx', requireAuth, (_req, res) => {
  const controllers = db
    .prepare(
      `SELECT p.*, s.name as site_name, s.home_area_code as site_home_area_code,
              s.timezone as site_timezone, s.site_code as site_code,
              COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e.timezone), ''), 'Asia/Manila') as effective_timezone,
              tp.name as tariff_plan_name,
              ac.area_name as home_area_name, ac.region as home_area_region,
              (SELECT r.detected_profile FROM raw_smdr_records r
               WHERE r.pbx_id = p.id AND r.parse_status = 'parsed' AND r.detected_profile IS NOT NULL
               ORDER BY r.id DESC LIMIT 1) as last_detected_profile
       FROM pbx_systems p
       LEFT JOIN sites s ON s.id = p.site_id
       LEFT JOIN enterprises e ON e.id = s.enterprise_id
       LEFT JOIN tariff_plans tp ON tp.id = p.default_tariff_plan_id
       LEFT JOIN area_codes ac ON ac.area_code = p.home_area_code`
    )
    .all() as Array<{ id: number; effective_timezone: string; [key: string]: unknown }>;
  const events = db
    .prepare(
      `SELECT e.*, p.name as pbx_name
       FROM pbx_connection_events e JOIN pbx_systems p ON p.id = e.pbx_id
       ORDER BY e.id DESC LIMIT 40`
    )
    .all();

  const tzByPbx = new Map<number, string>();
  for (const c of controllers) {
    tzByPbx.set(c.id, isValidIanaTimeZone(c.effective_timezone) ? c.effective_timezone : 'Asia/Manila');
  }

  const latestCallRow = db
    .prepare('SELECT MAX(COALESCE(local_business_date, substr(started_at, 1, 10))) as latestDay FROM logical_calls')
    .get() as { latestDay: string | null } | undefined;
  const anchorIso =
    latestCallRow?.latestDay && isValidIsoDate(latestCallRow.latestDay)
      ? latestCallRow.latestDay
      : utcIsoToLocalDate(new Date(), getDefaultControllerTimeZone());
  const anchorDate = new Date(`${anchorIso}T00:00:00Z`);
  // Pad the query window to cover UTC +/- 14h timezone offsets around the 7-day display range
  const windowStartIso = new Date(anchorDate.getTime() - 8 * 86400_000).toISOString().slice(0, 10);
  const windowEndIso = new Date(anchorDate.getTime() + 2 * 86400_000).toISOString().slice(0, 10);

  const callRows = db
    .prepare(
      `SELECT pbx_id, started_at, local_business_date
       FROM logical_calls
       WHERE COALESCE(local_business_date, substr(started_at, 1, 10)) >= ?
         AND COALESCE(local_business_date, substr(started_at, 1, 10)) <= ?`
    )
    .all(windowStartIso, windowEndIso) as Array<{ pbx_id: number; started_at: string; local_business_date: string | null }>;

  const errorEventRows = db
    .prepare(
      `SELECT pbx_id, occurred_at
       FROM pbx_connection_events
       WHERE (LOWER(event_type) LIKE '%error%' OR LOWER(event_type) LIKE '%disconnect%' OR LOWER(event_type) LIKE '%fail%')
         AND substr(occurred_at, 1, 10) >= ?
         AND substr(occurred_at, 1, 10) <= ?`
    )
    .all(windowStartIso, windowEndIso) as Array<{ pbx_id: number; occurred_at: string }>;

  const callMap = new Map<string, number>();
  for (const row of callRows) {
    const tz = tzByPbx.get(row.pbx_id) ?? 'Asia/Manila';
    const { localDate, hour } = utcIsoToLocalDateHour(row.started_at, tz);
    const key = `${row.pbx_id}|${localDate}|${hour}`;
    callMap.set(key, (callMap.get(key) ?? 0) + 1);
  }
  const errMap = new Map<string, number>();
  for (const row of errorEventRows) {
    const tz = tzByPbx.get(row.pbx_id) ?? 'Asia/Manila';
    const { localDate, hour } = utcIsoToLocalDateHour(row.occurred_at, tz);
    const key = `${row.pbx_id}|${localDate}|${hour}`;
    errMap.set(key, (errMap.get(key) ?? 0) + 1);
  }

  const days: string[] = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(anchorDate.getTime() - i * 86400_000);
    days.push(d.toISOString().slice(0, 10));
  }

  const coverage: Record<number, Array<{ date: string; hours: Array<{ hour: number; state: 'ok' | 'gap' | 'none'; count: number }> }>> = {};
  for (const c of controllers) {
    coverage[c.id] = days.map((date) => ({
      date,
      hours: Array.from({ length: 24 }, (_unused, hour) => {
        const key = `${c.id}|${date}|${hour}`;
        const count = callMap.get(key) ?? 0;
        const hasErr = (errMap.get(key) ?? 0) > 0;
        const state: 'ok' | 'gap' | 'none' = count > 0 ? 'ok' : hasErr ? 'gap' : 'none';
        return { hour, state, count };
      }),
    }));
  }

  res.json({
    controllers,
    events,
    coverage,
    profiles: [
      {
        code: AUTO_DETECT_PROFILE_META.code,
        name: AUTO_DETECT_PROFILE_META.name,
        recordLength: AUTO_DETECT_PROFILE_META.recordLength,
      },
      ...Object.values(SMDR_PROFILES).map((p) => ({
        code: p.code,
        name: p.name,
        recordLength: p.recordLength,
      })),
    ],
    recommendedOptions: RECOMMENDED_MIVB_SMDR_OPTIONS,
    simulator: getSimulatorStatus(),
  });
});

apiRouter.put('/pbx/:id/tariff-plan', requireAuth, requireRole('Billing Administrator', 'System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid PBX controller ID.' });
    return;
  }
  const schema = z.object({ tariffPlanId: z.number().int().positive('Please select a valid tariff plan.').nullable() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff plan selection' });
    return;
  }
  const pbx = db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(id);
  if (!pbx) {
    res.status(404).json({ error: 'PBX controller not found' });
    return;
  }
  if (parsed.data.tariffPlanId !== null) {
    const plan = db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(parsed.data.tariffPlanId);
    if (!plan) {
      res.status(404).json({ error: 'Selected tariff plan not found' });
      return;
    }
  }
  db.prepare('UPDATE pbx_systems SET default_tariff_plan_id = ? WHERE id = ?').run(parsed.data.tariffPlanId, id);
  logAudit(req.user!.username, 'UPDATE_PBX_TARIFF_PLAN', 'pbx_system', id, `Assigned tariff plan #${parsed.data.tariffPlanId}`);
  res.json({ ok: true });
});

apiRouter.post('/pbx', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    siteId: z.number().int().positive('Please select a valid site.'),
    name: z.string().trim().min(2, 'PBX controller name must be at least 2 characters.').max(80, 'PBX controller name must be 80 characters or fewer.'),
    ipAddress: z.string().trim().min(3, 'IP address or hostname must be at least 3 characters.').max(120, 'IP address or hostname must be 120 characters or fewer.'),
    smdrPort: z.number().int().min(1, 'SMDR port must be between 1 and 65535.').max(65535, 'SMDR port must be between 1 and 65535.').default(1752),
    systemId: z.string().trim().min(1, 'System ID is required.').max(10, 'System ID must be 10 characters or fewer.'),
    softwareVersion: z.string().trim().min(1, 'Software version is required.').max(20, 'Software version must be 20 characters or fewer.').default('10.6'),
    parserProfile: z.string().default(AUTO_DETECT_PROFILE_CODE),
    timezone: z.string().trim().min(2, 'Timezone must be at least 2 characters.').max(60, 'Timezone must be 60 characters or fewer.').nullable().optional(),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/, 'Home area code must start with 0 followed by 1 to 3 digits.').optional(),
    trunkAccessCode: z.string().trim().max(4, 'Trunk access code must be 4 characters or fewer.').default('9'),
    digitInputMode: z.enum(['user', 'smdr']).default('smdr'),
    defaultTariffPlanId: z.number().int().positive('Please select a valid tariff plan.').nullable().optional(),
    collectionEnabled: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid PBX configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!PROFILE_CODE_SET.has(d.parserProfile)) {
    res.status(400).json({ error: `Unsupported SMDR parser profile "${d.parserProfile}".` });
    return;
  }
  if (d.timezone !== undefined && d.timezone !== null && !isValidIanaTimeZone(d.timezone)) {
    res.status(400).json({ error: `Invalid IANA timezone "${d.timezone}".` });
    return;
  }
  const site = db.prepare('SELECT id, home_area_code, timezone FROM sites WHERE id = ?').get(d.siteId) as
    | { id: number; home_area_code: string; timezone: string }
    | undefined;
  if (!site) {
    res.status(404).json({ error: 'Selected enterprise site not found.' });
    return;
  }
  if (d.defaultTariffPlanId !== undefined && d.defaultTariffPlanId !== null) {
    if (!db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(d.defaultTariffPlanId)) {
      res.status(404).json({ error: 'Selected tariff plan not found.' });
      return;
    }
  }
  const resolvedHomeAreaCode = d.homeAreaCode || site.home_area_code || '02';

  const info = db
    .prepare(
      `INSERT INTO pbx_systems (
        site_id, name, ip_address, smdr_port, system_id, software_version, parser_profile, timezone,
        collection_enabled, home_area_code, trunk_access_code, digit_input_mode, default_tariff_plan_id,
        status, smdr_options_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      d.siteId,
      d.name.trim(),
      d.ipAddress.trim(),
      d.smdrPort,
      d.systemId.trim(),
      d.softwareVersion.trim(),
      d.parserProfile,
      d.timezone ? d.timezone.trim() : null,
      d.collectionEnabled ? 1 : 0,
      resolvedHomeAreaCode,
      d.trunkAccessCode.trim(),
      d.digitInputMode,
      d.defaultTariffPlanId ?? null,
      d.collectionEnabled ? 'disconnected' : 'disabled',
      JSON.stringify(RECOMMENDED_MIVB_SMDR_OPTIONS)
    );
  const newId = Number(info.lastInsertRowid);
  if (d.collectionEnabled) smdrCollector.connectController(newId);
  logAudit(req.user!.username, 'CREATE_PBX', 'pbx_system', newId, `Added controller ${d.name} (${d.ipAddress}:${d.smdrPort}, Area ${resolvedHomeAreaCode})`);
  res.status(201).json({ id: newId });
});

apiRouter.post('/pbx/sites', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    siteName: z.string().trim().min(2, 'Site name must be at least 2 characters.').max(80, 'Site name must be 80 characters or fewer.'),
    siteCode: z.string().trim().min(2, 'Site code must be at least 2 characters.').max(20, 'Site code must be 20 characters or fewer.'),
    pbxName: z.string().trim().min(2, 'PBX controller name must be at least 2 characters.').max(80, 'PBX controller name must be 80 characters or fewer.'),
    ipAddress: z.string().trim().min(3, 'IP address or hostname must be at least 3 characters.').max(120, 'IP address or hostname must be 120 characters or fewer.'),
    smdrPort: z.number().int().min(1, 'SMDR port must be between 1 and 65535.').max(65535, 'SMDR port must be between 1 and 65535.').default(1752),
    systemId: z.string().trim().min(1, 'System ID is required.').max(10, 'System ID must be 10 characters or fewer.'),
    softwareVersion: z.string().trim().min(1, 'Software version is required.').max(20, 'Software version must be 20 characters or fewer.').default('10.6'),
    parserProfile: z.string().default(AUTO_DETECT_PROFILE_CODE),
    timezone: z.string().trim().min(2, 'Timezone must be at least 2 characters.').max(60, 'Timezone must be 60 characters or fewer.').default('Asia/Manila'),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/, 'Home area code must start with 0 followed by 1 to 3 digits.').default('02'),
    trunkAccessCode: z.string().trim().max(4, 'Trunk access code must be 4 characters or fewer.').default('9'),
    digitInputMode: z.enum(['user', 'smdr']).default('smdr'),
    initialReconnectSec: z.number().int().min(1, 'Initial reconnect delay must be between 1 and 300 seconds.').max(300, 'Initial reconnect delay must be between 1 and 300 seconds.').default(5),
    maxReconnectSec: z.number().int().min(5, 'Max reconnect delay must be between 5 and 3600 seconds.').max(3600, 'Max reconnect delay must be between 5 and 3600 seconds.').default(60),
    collectionEnabled: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid site or PBX configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!PROFILE_CODE_SET.has(d.parserProfile)) {
    res.status(400).json({ error: `Unsupported SMDR parser profile "${d.parserProfile}".` });
    return;
  }
  if (!isValidIanaTimeZone(d.timezone)) {
    res.status(400).json({ error: `Invalid IANA timezone "${d.timezone}".` });
    return;
  }
  const cleanCode = d.siteCode.toUpperCase();
  const duplicateSite = db.prepare('SELECT id FROM sites WHERE site_code = ?').get(cleanCode);
  if (duplicateSite) {
    res.status(409).json({ error: `Site code ${cleanCode} already exists.` });
    return;
  }
  const ent = db.prepare('SELECT id FROM enterprises LIMIT 1').get() as { id: number } | undefined;
  if (!ent) {
    res.status(400).json({ error: 'Enterprise record not initialized.' });
    return;
  }

  let siteId = 0;
  let pbxId = 0;
  db.transaction(() => {
    const siteIns = db
      .prepare('INSERT INTO sites (enterprise_id, name, site_code, home_area_code, timezone) VALUES (?, ?, ?, ?, ?)')
      .run(ent.id, d.siteName, cleanCode, d.homeAreaCode, d.timezone);
    siteId = Number(siteIns.lastInsertRowid);

    const pbxIns = db
      .prepare(
        `INSERT INTO pbx_systems (
          site_id, name, ip_address, smdr_port, system_id, software_version, parser_profile,
          collection_enabled, home_area_code, trunk_access_code, digit_input_mode,
          initial_reconnect_sec, max_reconnect_sec, status, smdr_options_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        siteId,
        d.pbxName,
        d.ipAddress,
        d.smdrPort,
        d.systemId,
        d.softwareVersion,
        d.parserProfile,
        d.collectionEnabled ? 1 : 0,
        d.homeAreaCode,
        d.trunkAccessCode,
        d.digitInputMode,
        d.initialReconnectSec,
        Math.max(d.initialReconnectSec, d.maxReconnectSec),
        d.collectionEnabled ? 'disconnected' : 'disabled',
        JSON.stringify(RECOMMENDED_MIVB_SMDR_OPTIONS)
      );
    pbxId = Number(pbxIns.lastInsertRowid);
  })();

  if (d.collectionEnabled) smdrCollector.connectController(pbxId);
  logAudit(req.user!.username, 'CREATE_SITE', 'sites', siteId, `Added site ${d.siteName} (${cleanCode}) with controller ${d.pbxName}`);
  res.status(201).json({ siteId, pbxId });
});

apiRouter.put('/pbx/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid PBX controller ID.' });
    return;
  }
  const existing = db.prepare('SELECT * FROM pbx_systems WHERE id = ?').get(id) as
    | {
        id: number;
        site_id: number;
        name: string;
        ip_address: string;
        smdr_port: number;
        system_id: string;
        software_version: string;
        parser_profile: string;
        home_area_code: string;
        trunk_access_code: string;
        digit_input_mode: 'user' | 'smdr';
        default_tariff_plan_id: number | null;
        initial_reconnect_sec: number;
        max_reconnect_sec: number;
        collection_enabled: number;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'PBX controller not found' });
    return;
  }

  const schema = z.object({
    siteId: z.number().int().positive().optional(),
    siteName: z.string().trim().min(2).max(80).optional(),
    timezone: z.string().trim().min(2).max(60).nullable().optional(),
    name: z.string().trim().min(2).max(80).optional(),
    ipAddress: z.string().trim().min(3).max(120).optional(),
    smdrPort: z.number().int().min(1).max(65535).optional(),
    systemId: z.string().trim().min(1).max(10).optional(),
    softwareVersion: z.string().trim().min(1).max(20).optional(),
    parserProfile: z.string().min(2).max(40).optional(),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/).optional(),
    trunkAccessCode: z.string().trim().max(4).optional(),
    digitInputMode: z.enum(['user', 'smdr']).optional(),
    initialReconnectSec: z.number().int().min(1).max(300).optional(),
    maxReconnectSec: z.number().int().min(5).max(3600).optional(),
    defaultTariffPlanId: z.number().int().positive().nullable().optional(),
    collectionEnabled: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid PBX controller configuration', issues: parsed.error.issues });
    return;
  }

  const d = parsed.data;
  if (d.parserProfile !== undefined && !PROFILE_CODE_SET.has(d.parserProfile)) {
    res.status(400).json({ error: `Unsupported SMDR parser profile "${d.parserProfile}".` });
    return;
  }
  if (d.timezone !== undefined && d.timezone !== null && !isValidIanaTimeZone(d.timezone)) {
    res.status(400).json({ error: `Invalid IANA timezone "${d.timezone}".` });
    return;
  }
  let targetSiteArea: string | null = null;
  if (d.siteId !== undefined) {
    const site = db.prepare('SELECT id, home_area_code FROM sites WHERE id = ?').get(d.siteId) as
      | { id: number; home_area_code: string }
      | undefined;
    if (!site) {
      res.status(404).json({ error: 'Selected enterprise site not found.' });
      return;
    }
    targetSiteArea = site.home_area_code;
  }
  if (d.defaultTariffPlanId !== undefined && d.defaultTariffPlanId !== null) {
    if (!db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(d.defaultTariffPlanId)) {
      res.status(404).json({ error: 'Selected tariff plan not found.' });
      return;
    }
  }

  const existingPbxTz = (db.prepare('SELECT timezone FROM pbx_systems WHERE id = ?').get(id) as { timezone?: string | null } | undefined)?.timezone ?? null;
  const nextSiteId = d.siteId ?? existing.site_id;
  const nextName = d.name ?? existing.name;
  const nextIp = d.ipAddress ?? existing.ip_address;
  const nextPort = d.smdrPort ?? existing.smdr_port;
  const nextSysId = d.systemId ?? existing.system_id;
  const nextSw = d.softwareVersion ?? existing.software_version;
  const nextProfile = d.parserProfile ?? existing.parser_profile;
  const nextPbxTimezone = d.timezone !== undefined ? (d.timezone ? d.timezone.trim() : null) : existingPbxTz;
  const nextHomeArea = d.homeAreaCode ?? (d.siteId !== undefined && d.siteId !== existing.site_id && targetSiteArea ? targetSiteArea : existing.home_area_code);
  const nextTrunkAccess = d.trunkAccessCode ?? existing.trunk_access_code;
  const nextDigitMode = d.digitInputMode ?? existing.digit_input_mode;
  const nextInitRec = d.initialReconnectSec ?? existing.initial_reconnect_sec;
  const nextMaxRec = Math.max(nextInitRec, d.maxReconnectSec ?? existing.max_reconnect_sec);
  const nextPlanId = d.defaultTariffPlanId !== undefined ? d.defaultTariffPlanId : existing.default_tariff_plan_id;
  const nextEnabled = d.collectionEnabled !== undefined ? (d.collectionEnabled ? 1 : 0) : existing.collection_enabled;

  db.transaction(() => {
    db.prepare(
      `UPDATE pbx_systems
       SET site_id = ?, name = ?, ip_address = ?, smdr_port = ?, system_id = ?, software_version = ?,
           parser_profile = ?, timezone = ?, home_area_code = ?, trunk_access_code = ?, digit_input_mode = ?,
           initial_reconnect_sec = ?, max_reconnect_sec = ?,
           default_tariff_plan_id = ?, collection_enabled = ?
       WHERE id = ?`
    ).run(
      nextSiteId,
      nextName,
      nextIp,
      nextPort,
      nextSysId,
      nextSw,
      nextProfile,
      nextPbxTimezone,
      nextHomeArea,
      nextTrunkAccess,
      nextDigitMode,
      nextInitRec,
      nextMaxRec,
      nextPlanId,
      nextEnabled,
      id
    );

    if (d.siteName !== undefined || d.timezone !== undefined) {
      const siteRow = db.prepare('SELECT name, timezone, home_area_code FROM sites WHERE id = ?').get(nextSiteId) as
        | { name: string; timezone: string; home_area_code: string }
        | undefined;
      if (siteRow) {
        db.prepare('UPDATE sites SET name = ?, timezone = ?, home_area_code = ? WHERE id = ?').run(
          d.siteName ?? siteRow.name,
          d.timezone ? d.timezone.trim() : siteRow.timezone,
          d.homeAreaCode ?? siteRow.home_area_code,
          nextSiteId
        );
      }
    }
  })();

  const connChanged =
    nextEnabled !== existing.collection_enabled ||
    nextIp !== existing.ip_address ||
    nextPort !== existing.smdr_port ||
    nextInitRec !== existing.initial_reconnect_sec ||
    nextMaxRec !== existing.max_reconnect_sec;

  if (!nextEnabled) {
    smdrCollector.disconnectController(id);
    db.prepare("UPDATE pbx_systems SET status = 'disabled' WHERE id = ?").run(id);
  } else if (connChanged) {
    smdrCollector.connectController(id);
  }

  logAudit(req.user!.username, 'UPDATE_PBX', 'pbx_system', id, `Updated ${nextName} endpoint to ${nextIp}:${nextPort} (Area ${nextHomeArea})`);
  res.json({ ok: true });
});

apiRouter.delete('/pbx/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid PBX controller ID.' });
    return;
  }
  const pbx = db.prepare('SELECT id, name FROM pbx_systems WHERE id = ?').get(id) as
    | { id: number; name: string }
    | undefined;
  if (!pbx) {
    res.status(404).json({ error: 'PBX controller not found' });
    return;
  }
  const totalCount = (db.prepare('SELECT COUNT(*) as c FROM pbx_systems').get() as { c: number }).c;
  if (totalCount <= 1) {
    res.status(409).json({ error: 'Cannot delete the last remaining PBX controller.' });
    return;
  }
  const lockedRef = hasLockedReferencesForEntity('pbx_id', id);
  if (lockedRef.locked) {
    res.status(409).json({
      error: `Cannot delete PBX controller "${pbx.name}" because ${lockedRef.count} call record(s) belong to a locked billing period${lockedRef.periodCode ? ` (${lockedRef.periodCode})` : ''}. Disable collection instead.`,
    });
    return;
  }

  smdrCollector.disconnectController(id);
  db.transaction(() => {
    db.prepare('DELETE FROM alert_events WHERE pbx_id = ? OR logical_call_id IN (SELECT id FROM logical_calls WHERE pbx_id = ?)').run(id, id);
    db.prepare('DELETE FROM call_legs WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (SELECT id FROM logical_calls WHERE pbx_id = ?)').run(id);
    db.prepare('DELETE FROM logical_calls WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM smdr_parse_errors WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM raw_smdr_records WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM pbx_connection_events WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM trunks WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM trunk_groups WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM extension_assignments WHERE extension_id IN (SELECT id FROM extensions WHERE pbx_id = ?)').run(id);
    db.prepare('DELETE FROM extensions WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM pbx_systems WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_PBX', 'pbx_system', id, `Removed PBX controller ${pbx.name}`);
  res.json({ deleted: true });
});

apiRouter.post('/pbx/:id/test', requireAuth, requireRole('System Administrator'), asyncHandler(async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid PBX controller ID.' });
    return;
  }
  const pbx = db.prepare('SELECT ip_address, smdr_port FROM pbx_systems WHERE id = ?').get(id) as
    | { ip_address: string; smdr_port: number }
    | undefined;
  if (!pbx) {
    res.status(404).json({ error: 'Controller not found' });
    return;
  }
  const result = await testTcpConnectivity(pbx.ip_address, pbx.smdr_port);
  res.json(result);
}));

apiRouter.post('/pbx/:id/toggle', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid PBX controller ID.' });
    return;
  }
  const pbx = db.prepare('SELECT id, name, collection_enabled FROM pbx_systems WHERE id = ?').get(id) as
    | { id: number; name: string; collection_enabled: number }
    | undefined;
  if (!pbx) {
    res.status(404).json({ error: 'Controller not found' });
    return;
  }
  const nextState = pbx.collection_enabled ? 0 : 1;
  db.prepare('UPDATE pbx_systems SET collection_enabled = ? WHERE id = ?').run(nextState, id);
  if (nextState) smdrCollector.connectController(id);
  else smdrCollector.disconnectController(id);
  logAudit(req.user!.username, 'TOGGLE_PBX_COLLECTOR', 'pbx_system', id, `${pbx.name} collection ${nextState ? 'enabled' : 'disabled'}`);
  res.json({ collectionEnabled: Boolean(nextState) });
});

apiRouter.post('/simulator/burst', requireAuth, requireRole('System Administrator'), (req, res) => {
  const fragmented = Boolean(req.body?.fragmented);
  const result = emitSimulatedBurst(fragmented);
  logAudit(req.user!.username, 'SIMULATOR_BURST', 'simulator', null, `Emitted ${result.sentCount} SMDR records (fragmented=${fragmented})`);
  res.json(result);
});

// SMDR Inspector, Raw Records, Quarantine & Imports
apiRouter.get('/smdr/profiles', requireAuth, (_req, res) => {
  res.json({ profiles: Object.values(SMDR_PROFILES), autoProfile: AUTO_DETECT_PROFILE_META });
});

apiRouter.get(
  '/smdr/errors',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Auditor'),
  (_req, res) => {
  const errors = db
    .prepare(
      `SELECT e.*, p.name as pbx_name, p.parser_profile as configured_profile
       FROM smdr_parse_errors e
       JOIN pbx_systems p ON p.id = e.pbx_id
       ORDER BY e.resolved ASC, e.id DESC LIMIT 100`
    )
    .all();
  const totalUnresolved = (
    db.prepare('SELECT COUNT(*) as c FROM smdr_parse_errors WHERE resolved = 0').get() as { c: number }
  ).c;
  const rawRecords = db
    .prepare(
      `SELECT r.*, p.name as pbx_name
       FROM raw_smdr_records r JOIN pbx_systems p ON p.id = r.pbx_id
       ORDER BY r.id DESC LIMIT 60`
    )
    .all();
  res.json({ errors, totalUnresolved, rawRecords });
});

apiRouter.get(
  '/smdr/stream',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Auditor'),
  (req, res) => {
  const rawPbxId = req.query.pbxId;
  const pbxId =
    typeof rawPbxId === 'string' && rawPbxId !== '' && rawPbxId !== 'all' ? parsePositiveInt(rawPbxId) : null;
  if (typeof rawPbxId === 'string' && rawPbxId !== '' && rawPbxId !== 'all' && !pbxId) {
    res.status(400).json({ error: 'Invalid pbxId filter' });
    return;
  }

  const rawLimit = req.query.limit;
  const parsedLimit = rawLimit !== undefined ? parsePositiveInt(rawLimit) : 60;
  const limit = parsedLimit ? Math.min(120, Math.max(10, parsedLimit)) : 60;

  const sinceRaw = req.query.sinceId;
  const sinceId =
    typeof sinceRaw === 'string' && sinceRaw !== '' ? parsePositiveInt(sinceRaw) : null;
  if (typeof sinceRaw === 'string' && sinceRaw !== '' && !sinceId) {
    res.status(400).json({ error: 'Invalid sinceId cursor' });
    return;
  }

  const conds: string[] = [];
  const params: unknown[] = [];
  if (pbxId) {
    conds.push('r.pbx_id = ?');
    params.push(pbxId);
  }
  if (sinceId) {
    conds.push('r.id > ?');
    params.push(sinceId);
  }
  const whereClause = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT r.id, r.pbx_id, p.name as pbx_name, r.received_at, r.source_type,
              r.parse_status, r.detected_profile, r.record_length, r.raw_text
       FROM raw_smdr_records r
       JOIN pbx_systems p ON p.id = r.pbx_id
       ${whereClause}
       ORDER BY r.id DESC
       LIMIT ?`
    )
    .all(...params, limit) as Array<{
    id: number;
    pbx_id: number;
    pbx_name: string;
    received_at: string;
    source_type: string;
    parse_status: string;
    detected_profile: string | null;
    record_length: number;
    raw_text: string;
  }>;

  const lines = rows.slice().reverse();
  const latestId = rows[0]?.id ?? sinceId ?? 0;

  let spoolSizeBytes = 0;
  let spoolFiles = 0;
  if (fs.existsSync(SPOOL_DIR)) {
    for (const f of fs.readdirSync(SPOOL_DIR)) {
      const st = fs.lstatSync(path.join(SPOOL_DIR, f), { throwIfNoEntry: false });
      if (st && !st.isSymbolicLink() && st.isFile()) {
        spoolFiles += 1;
        spoolSizeBytes += st.size;
      }
    }
  }

  const collectorSummary = db
    .prepare(
      `SELECT COUNT(*) as total,
              COALESCE(SUM(CASE WHEN collection_enabled = 1 THEN 1 ELSE 0 END), 0) as enabled,
              COALESCE(SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END), 0) as connected
       FROM pbx_systems`
    )
    .get() as { total: number; enabled: number; connected: number };

  res.json({
    lines,
    latestId,
    spoolSizeBytes,
    spoolFiles,
    collectorSummary,
    simulator: getSimulatorStatus(),
  });
});

apiRouter.post('/smdr/import', requireAuth, requireRole('System Administrator'), upload.single('file'), (req, res) => {
  const rawPbxId = req.body?.pbxId;
  const pbxId = rawPbxId !== undefined && rawPbxId !== '' ? parsePositiveInt(rawPbxId) : getDefaultPbxId();
  let fileName = 'pasted_smdr.log';
  let content = typeof req.body?.content === 'string' ? req.body.content : '';
  let resolvedUpload: string | null = null;

  try {
    if (req.file) {
      const candidatePath = resolveUploadedImportFile(req.file.path);
      if (!candidatePath) {
        res.status(400).json({ error: 'Invalid upload path' });
        return;
      }
      resolvedUpload = candidatePath;
      fileName = path.basename(req.file.originalname || 'smdr.log').replace(/[\r\n"]/g, '').slice(0, 120) || 'smdr.log';
      content = fs.readFileSync(resolvedUpload, 'utf8');
    }

    if (!pbxId) {
      res.status(400).json({ error: 'Invalid PBX controller ID.' });
      return;
    }
    if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(pbxId)) {
      res.status(404).json({ error: 'Target PBX controller not found.' });
      return;
    }

    if (!content.trim()) {
      res.status(400).json({ error: 'No SMDR content provided.' });
      return;
    }

    const summary = importHistoricalSmdrContent(pbxId, fileName, content);
    logAudit(req.user!.username, 'IMPORT_SMDR', 'pbx_system', pbxId, `Imported ${fileName}: ${summary.imported} parsed, ${summary.quarantined} quarantined`);
    res.json(summary);
  } finally {
    if (resolvedUpload && fs.existsSync(resolvedUpload)) {
      try {
        fs.unlinkSync(resolvedUpload);
      } catch {
        // Ignore cleanup failure on temporary upload
      }
    }
  }
});

apiRouter.post('/smdr/reprocess', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    errorIds: z.array(z.number().int().positive('Error record ID must be a positive integer.')).min(1, 'Select at least one quarantined record to reprocess.').optional(),
    allUnresolved: z.boolean().optional(),
    overrideProfileCode: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid reprocess payload', issues: parsed.error.issues });
    return;
  }
  if (!parsed.data.allUnresolved && (!parsed.data.errorIds || parsed.data.errorIds.length === 0)) {
    res.status(400).json({ error: 'Select at least one quarantined record or set allUnresolved to true.' });
    return;
  }
  if (parsed.data.overrideProfileCode && !PROFILE_CODE_SET.has(parsed.data.overrideProfileCode)) {
    res.status(400).json({ error: `Unsupported override profile "${parsed.data.overrideProfileCode}".` });
    return;
  }
  const targetIds =
    parsed.data.errorIds && parsed.data.errorIds.length > 0
      ? parsed.data.errorIds
      : (
          db.prepare('SELECT id FROM smdr_parse_errors WHERE resolved = 0 ORDER BY id ASC').all() as Array<{
            id: number;
          }>
        ).map((row) => row.id);
  const result = reprocessQuarantinedRecords(targetIds, parsed.data.overrideProfileCode);
  const heldSummary = result.held > 0 ? `, ${result.held} held for locked period` : '';
  logAudit(
    req.user!.username,
    'REPROCESS_SMDR',
    'smdr_parse_errors',
    null,
    `Reprocessed ${targetIds.length} records: ${result.resolved} resolved${heldSummary}, ${result.stillFailing} still failing`
  );
  res.json(result);
});

apiRouter.get(
  '/smdr/locked-held',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Auditor'),
  (_req, res) => {
  const rows = db
    .prepare(
      `SELECT r.id, r.pbx_id, p.name as pbx_name, r.received_at, r.source_type, r.source_file,
              r.source_line, r.raw_text, r.detected_profile, r.correlation_status,
              r.correlation_attempts, r.correlation_error, r.locked_period_id,
              bp.period_code as locked_period_code
       FROM raw_smdr_records r
       JOIN pbx_systems p ON p.id = r.pbx_id
       LEFT JOIN billing_periods bp ON bp.id = r.locked_period_id
       WHERE r.correlation_status = 'locked_period_held'
       ORDER BY r.id DESC
       LIMIT 200`
    )
    .all();
  res.json({ rows, totalHeld: rows.length });
});

apiRouter.post('/smdr/replay', requireAuth, requireRole('System Administrator'), (req, res) => {
  if (isDatabaseRestoreInProgress()) {
    res.status(503).json({ error: 'Database restore in progress. Retry pending SMDR replay once restore completes.' });
    return;
  }
  const schema = z.object({ pbxId: z.number().int().positive('PBX controller ID must be a positive integer.').optional() });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid replay payload', issues: parsed.error.issues });
    return;
  }
  const result = replayPendingRawRecords(parsed.data.pbxId);
  logAudit(
    req.user!.username,
    'REPLAY_PENDING_SMDR',
    'raw_smdr_records',
    parsed.data.pbxId ?? null,
    `Scanned ${result.scanned}: replayed=${result.replayed}, held=${result.held}, quarantined=${result.quarantined}, failed=${result.failed}`
  );
  res.json(result);
});

apiRouter.post('/smdr/locked-held/:id/reprocess', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  if (isDatabaseRestoreInProgress()) {
    res.status(503).json({ error: 'Database restore in progress. Retry reprocessing once restore completes.' });
    return;
  }
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid raw SMDR record ID.' });
    return;
  }
  const row = db
    .prepare(
      `SELECT r.id, r.pbx_id, r.raw_text, r.received_at, r.correlation_status,
              p.site_id, p.parser_profile, p.home_area_code, p.trunk_access_code, p.digit_input_mode
       FROM raw_smdr_records r
       JOIN pbx_systems p ON p.id = r.pbx_id
       WHERE r.id = ?`
    )
    .get(id) as
    | {
        id: number;
        pbx_id: number;
        raw_text: string;
        received_at: string;
        correlation_status: string;
        site_id: number;
        parser_profile: string;
        home_area_code: string;
        trunk_access_code: string;
        digit_input_mode: 'user' | 'smdr';
      }
    | undefined;
  if (!row) {
    res.status(404).json({ error: 'Held raw SMDR record not found.' });
    return;
  }
  if (row.correlation_status !== 'locked_period_held') {
    res.status(409).json({ error: `Record #${id} is not in locked_period_held state (${row.correlation_status}).` });
    return;
  }
  const receivedDate = row.received_at ? new Date(row.received_at) : new Date();
  const validReceived = Number.isNaN(receivedDate.getTime()) ? new Date() : receivedDate;
  const parsed = parseSmdrRecord(row.raw_text, row.parser_profile, validReceived, getControllerTimeZone(row.pbx_id));
  if (!parsed.ok) {
    res.status(422).json({ error: parsed.errorMessage || 'Unable to parse held SMDR record.' });
    return;
  }
  const hadLeg = Boolean(db.prepare('SELECT id FROM call_legs WHERE raw_record_id = ?').get(row.id));
  const corr = db.transaction(() => {
    const c = processAndCorrelateParsedLeg({
      rawRecordId: row.id,
      pbxId: row.pbx_id,
      siteId: row.site_id,
      homeAreaCode: row.home_area_code,
      trunkAccessCode: row.trunk_access_code,
      digitInputMode: row.digit_input_mode,
      parsed,
    });
    if (!c.heldReason && !hadLeg) {
      db.prepare('UPDATE pbx_systems SET records_received = records_received + 1 WHERE id = ?').run(row.pbx_id);
    }
    return c;
  })();

  if (corr.heldReason === 'locked_period') {
    res.status(409).json({
      error: corr.lockedPeriodCode
        ? `Billing period ${corr.lockedPeriodCode} or correlated call remains locked.`
        : 'Target billing period or correlated call remains locked.',
      heldReason: corr.heldReason,
    });
    return;
  }

  logAudit(req.user!.username, 'REPROCESS_HELD_SMDR', 'raw_smdr_records', id, `Correlated held SMDR record #${id} into logical call #${corr.logicalCallId}`);
  res.json({ ok: true, logicalCallId: corr.logicalCallId });
});

// Carrier-Neutral Tariff Plans, Outbound Rules & Billing Periods
apiRouter.get('/tariffs', requireAuth, (req, res) => {
  const deptScope = getDepartmentScope(req.user);
  const plans = db.prepare('SELECT * FROM tariff_plans ORDER BY is_default DESC, id ASC').all() as Array<{ id: number; [k: string]: unknown }>;
  const rawVersions = db.prepare('SELECT * FROM rate_versions ORDER BY effective_from DESC, id DESC').all() as Array<{
    id: number;
    tariff_plan_id: number;
    effective_from: string;
    effective_to?: string | null;
    is_active: number;
    [k: string]: unknown;
  }>;
  const todayIso = utcIsoToLocalDate(new Date(), getDefaultControllerTimeZone());
  const inForceByPlan = new Map<number, number>();
  for (const p of plans) {
    const eff = resolveEffectiveRateVersion(p.id, todayIso);
    if (eff) inForceByPlan.set(p.id, eff.id);
  }
  const versions = rawVersions.map((rv) => {
    const inForce = inForceByPlan.get(rv.tariff_plan_id) === rv.id;
    return {
      ...rv,
      in_force: inForce,
      effective_status: rv.is_active === 0 ? 'superseded' : inForce ? 'in_force' : rv.effective_from > todayIso ? 'scheduled' : 'historical',
    };
  });
  const patterns = db.prepare('SELECT * FROM digit_patterns ORDER BY call_type, priority DESC, id ASC').all();
  const periods = db.prepare('SELECT * FROM billing_periods ORDER BY period_code DESC').all();
  const adjustments = deptScope.scoped
    ? deptScope.departmentId
      ? db
          .prepare(
            `SELECT ba.*, bp.period_code, d.name as department_name
             FROM billing_adjustments ba
             JOIN billing_periods bp ON bp.id = ba.billing_period_id
             LEFT JOIN departments d ON d.id = ba.department_id
             WHERE ba.department_id = ?
             ORDER BY ba.id DESC`
          )
          .all(deptScope.departmentId)
      : []
    : db
        .prepare(
          `SELECT ba.*, bp.period_code, d.name as department_name
           FROM billing_adjustments ba
           JOIN billing_periods bp ON bp.id = ba.billing_period_id
           LEFT JOIN departments d ON d.id = ba.department_id
           ORDER BY ba.id DESC`
        )
        .all();
  const areaCodes = db.prepare('SELECT * FROM area_codes ORDER BY area_code ASC').all();
  const pbxDefaults =
    (db
      .prepare('SELECT home_area_code, trunk_access_code, digit_input_mode FROM pbx_systems ORDER BY id ASC LIMIT 1')
      .get() as { home_area_code: string; trunk_access_code: string; digit_input_mode: 'user' | 'smdr' } | undefined) ??
    { home_area_code: '02', trunk_access_code: '9', digit_input_mode: 'smdr' as const };

  const countRows = deptScope.scoped
    ? deptScope.departmentId
      ? (db
          .prepare(
            `SELECT lc.destination_type, COUNT(*) as count
             FROM logical_calls lc
             LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
             WHERE lc.direction = 'OUTBOUND'
               AND lc.billing_status = 'RATED'
               AND lc.department_id = ?
               AND ${OPEN_PERIOD_CALL_PREDICATE}
             GROUP BY lc.destination_type`
          )
          .all(deptScope.departmentId) as Array<{ destination_type: string; count: number }>)
      : []
    : (db
        .prepare(
          `SELECT lc.destination_type, COUNT(*) as count
           FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE lc.direction = 'OUTBOUND'
             AND lc.billing_status = 'RATED'
             AND ${OPEN_PERIOD_CALL_PREDICATE}
           GROUP BY lc.destination_type`
        )
        .all() as Array<{ destination_type: string; count: number }>);
  const ratedCallCounts: Record<string, number> = {};
  for (const r of countRows) {
    ratedCallCounts[r.destination_type] = r.count;
  }

  res.json({ plans, versions, patterns, periods, adjustments, areaCodes, pbxDefaults, ratedCallCounts });
});

apiRouter.post('/tariffs/plans', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2, 'Tariff plan name must be at least 2 characters.').max(80, 'Tariff plan name must be 80 characters or fewer.'),
    description: z.string().trim().max(240, 'Tariff plan description must be 240 characters or fewer.').default(''),
    localCallsFree: z.boolean().default(true),
    taxPercent: z.number().int().min(0, 'VAT percent cannot be negative.').max(50, 'VAT percent cannot exceed 50%.').default(12),
    isDefault: z.boolean().default(false),
    seedDefaultRules: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tariff plan payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const dupPlan = db.prepare('SELECT id FROM tariff_plans WHERE name = ?').get(d.name.trim());
  if (dupPlan) {
    res.status(409).json({ error: `Tariff plan "${d.name.trim()}" already exists.` });
    return;
  }
  const planId = db.transaction(() => {
    if (d.isDefault) {
      db.prepare('UPDATE tariff_plans SET is_default = 0').run();
    }
    const info = db
      .prepare(
        'INSERT INTO tariff_plans (name, description, currency, is_default, local_calls_free, tax_percent) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(d.name.trim(), d.description.trim(), 'PHP', d.isDefault ? 1 : 0, d.localCallsFree ? 1 : 0, d.taxPercent);
    const id = Number(info.lastInsertRowid);
    const rvInfo = db
      .prepare(
        "INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, is_active) VALUES (?, 'Initial Effective Tariff v1', '2026-01-01', 1)"
      )
      .run(id);
    const rvId = Number(rvInfo.lastInsertRowid);

    if (d.seedDefaultRules) {
      const ins = db.prepare(
        `INSERT INTO digit_patterns (
          rate_version_id, rate_name, call_type, pattern, priority,
          initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec,
          subscriber_markup_pct, min_duration_sec, connection_fee_centavos, rounding_mode, time_band, tax_percent, enabled
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'ceil', 'all', ?, 1)`
      );
      ins.run(rvId, 'Local Landline (Optional)', 'LOCAL', '*', 10, 200, 180, 100, 60, 15, d.taxPercent);
      ins.run(rvId, 'Domestic Long Distance (NDD)', 'NDD', '^0[2-8]', 20, 500, 60, 500, 60, 15, d.taxPercent);
      ins.run(rvId, 'Philippine Mobile Outbound', 'MOBILE', '^09', 30, 650, 60, 650, 60, 20, d.taxPercent);
      ins.run(rvId, 'International IDD Standard', 'IDD', '^00', 35, 2000, 60, 2000, 60, 20, d.taxPercent);
    }
    return id;
  })();
  logAudit(req.user!.username, 'CREATE_TARIFF_PLAN', 'tariff_plans', planId, `Created tariff plan ${d.name}`);
  res.status(201).json({ id: planId });
});

apiRouter.put('/tariffs/plans/:id', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid tariff plan ID' });
    return;
  }
  const schema = z.object({
    name: z.string().trim().min(2, 'Tariff plan name must be at least 2 characters.').max(80, 'Tariff plan name must be 80 characters or fewer.').optional(),
    description: z.string().trim().max(240, 'Tariff plan description must be 240 characters or fewer.').optional(),
    localCallsFree: z.boolean().optional(),
    taxPercent: z.number().int().min(0, 'VAT percent cannot be negative.').max(50, 'VAT percent cannot exceed 50%.').optional(),
    isDefault: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tariff plan update', issues: parsed.error.issues });
    return;
  }
  const existing = db.prepare('SELECT * FROM tariff_plans WHERE id = ?').get(id) as
    | { id: number; name: string; description: string; local_calls_free: number; tax_percent: number; is_default: number }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Tariff plan not found' });
    return;
  }
  const d = parsed.data;
  if (d.isDefault === false && existing.is_default) {
    res.status(409).json({ error: 'Cannot unset the default tariff plan. Set another plan as default first.' });
    return;
  }
  const trimmedName = d.name?.trim();
  if (trimmedName) {
    const duplicate = db.prepare('SELECT id FROM tariff_plans WHERE name = ? AND id != ?').get(trimmedName, id);
    if (duplicate) {
      res.status(409).json({ error: `Tariff plan "${trimmedName}" already exists.` });
      return;
    }
  }
  db.transaction(() => {
    if (d.isDefault) {
      db.prepare('UPDATE tariff_plans SET is_default = 0').run();
    }
    db.prepare(
      `UPDATE tariff_plans
       SET name = ?, description = ?, local_calls_free = ?, tax_percent = ?, is_default = ?
       WHERE id = ?`
    ).run(
      d.name?.trim() || existing.name,
      d.description !== undefined ? d.description.trim() : existing.description,
      d.localCallsFree !== undefined ? (d.localCallsFree ? 1 : 0) : existing.local_calls_free,
      d.taxPercent !== undefined ? d.taxPercent : existing.tax_percent,
      d.isDefault !== undefined ? (d.isDefault ? 1 : 0) : existing.is_default,
      id
    );
  })();
  logAudit(req.user!.username, 'UPDATE_TARIFF_PLAN', 'tariff_plans', id, `Updated tariff plan #${id}`);
  res.json({ ok: true });
});

apiRouter.delete('/tariffs/plans/:id', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid tariff plan ID' });
    return;
  }
  const plan = db.prepare('SELECT id, name, is_default FROM tariff_plans WHERE id = ?').get(id) as
    | { id: number; name: string; is_default: number }
    | undefined;
  if (!plan) {
    res.status(404).json({ error: 'Tariff plan not found' });
    return;
  }
  if (plan.is_default) {
    res.status(409).json({ error: 'Cannot delete the default tariff plan. Set another plan as default first.' });
    return;
  }
  const lockedPlan = isRateEntityLocked('plan', id);
  if (lockedPlan.locked) {
    res.status(409).json({
      error: `Cannot delete tariff plan "${plan.name}" because finalized charges in a locked billing period${lockedPlan.periodCode ? ` (${lockedPlan.periodCode})` : ''} reference it.`,
    });
    return;
  }
  db.transaction(() => {
    db.prepare('UPDATE pbx_systems SET default_tariff_plan_id = NULL WHERE default_tariff_plan_id = ?').run(id);
    db.prepare('UPDATE trunk_groups SET tariff_plan_id = NULL WHERE tariff_plan_id = ?').run(id);
    db.prepare(
      `UPDATE call_charges
       SET tariff_plan_id = CASE WHEN tariff_plan_id = ? THEN NULL ELSE tariff_plan_id END,
           rate_version_id = CASE WHEN rate_version_id IN (SELECT id FROM rate_versions WHERE tariff_plan_id = ?) THEN NULL ELSE rate_version_id END,
           digit_pattern_id = CASE WHEN digit_pattern_id IN (
             SELECT dp.id FROM digit_patterns dp JOIN rate_versions rv ON rv.id = dp.rate_version_id WHERE rv.tariff_plan_id = ?
           ) THEN NULL ELSE digit_pattern_id END
       WHERE tariff_plan_id = ?
          OR rate_version_id IN (SELECT id FROM rate_versions WHERE tariff_plan_id = ?)
          OR digit_pattern_id IN (
            SELECT dp.id FROM digit_patterns dp JOIN rate_versions rv ON rv.id = dp.rate_version_id WHERE rv.tariff_plan_id = ?
          )`
    ).run(id, id, id, id, id, id);
    db.prepare('DELETE FROM tariff_plans WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_TARIFF_PLAN', 'tariff_plans', id, `Deleted tariff plan ${plan.name}`);
  res.json({ deleted: true });
});

apiRouter.post('/tariffs/patterns', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    rateVersionId: z.number().int().positive('Please select a valid rate version.'),
    rateName: z.string().trim().min(2, 'Rate name must be at least 2 characters.').max(80, 'Rate name must be 80 characters or fewer.'),
    callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE']),
    pattern: z.string().trim().min(1, 'Digit pattern is required.').max(60, 'Digit pattern must be 60 characters or fewer.'),
    priority: z.number().int().min(1).max(999).default(25),
    initialChargePhp: z.number().min(0),
    initialIntervalSec: z.number().int().min(1),
    subsequentChargePhp: z.number().min(0),
    subsequentIntervalSec: z.number().int().min(1),
    connectionFeePhp: z.number().min(0).default(0),
    minimumChargePhp: z.number().min(0).default(0),
    minDurationSec: z.number().int().min(0).default(0),
    subscriberMarkupPct: z.number().min(0).max(300).default(15),
    fixedFeePhp: z.number().min(0).default(0),
    roundingMode: z.enum(['ceil', 'proportional']).default('ceil'),
    taxPercent: z.number().min(0).max(50).default(12),
    enabled: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tariff pattern', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!db.prepare('SELECT id FROM rate_versions WHERE id = ?').get(d.rateVersionId)) {
    res.status(404).json({ error: 'Rate version not found' });
    return;
  }
  const lockedVersion = isRateEntityLocked('version', d.rateVersionId);
  if (lockedVersion.locked) {
    res.status(409).json({
      error: `Cannot add tariff rules to rate version #${d.rateVersionId} because locked billing period${lockedVersion.periodCode ? ` (${lockedVersion.periodCode})` : ''} charges reference it. Publish a new tariff version instead.`,
    });
    return;
  }
  const cleanPattern = d.pattern.trim();
  const regexCheck = isSafeRegexPattern(cleanPattern);
  if (!regexCheck.ok) {
    res.status(400).json({ error: regexCheck.error || 'Invalid digit pattern' });
    return;
  }
  const info = db
    .prepare(
      `INSERT INTO digit_patterns (
        rate_version_id, rate_name, call_type, pattern, priority,
        initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec,
        connection_fee_centavos, minimum_charge_centavos, min_duration_sec, subscriber_markup_pct, fixed_fee_centavos, rounding_mode, tax_percent, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      d.rateVersionId,
      d.rateName.trim(),
      d.callType,
      cleanPattern,
      d.priority,
      phpToCentavos(d.initialChargePhp),
      d.initialIntervalSec,
      phpToCentavos(d.subsequentChargePhp),
      d.subsequentIntervalSec,
      phpToCentavos(d.connectionFeePhp),
      phpToCentavos(d.minimumChargePhp),
      d.minDurationSec,
      d.subscriberMarkupPct,
      phpToCentavos(d.fixedFeePhp),
      d.roundingMode,
      d.taxPercent,
      d.enabled ? 1 : 0
    );
  logAudit(req.user!.username, 'CREATE_TARIFF_PATTERN', 'digit_patterns', Number(info.lastInsertRowid), `Created tariff ${d.rateName} (${d.callType})`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

apiRouter.put('/tariffs/patterns/:id', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid tariff rule ID' });
    return;
  }
  const schema = z.object({
    rateName: z.string().trim().min(2, 'Rate name must be at least 2 characters.').max(80, 'Rate name must be 80 characters or fewer.').optional(),
    callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE']).optional(),
    pattern: z.string().trim().min(1, 'Digit pattern is required.').max(60, 'Digit pattern must be 60 characters or fewer.').optional(),
    priority: z.number().int().min(1).max(999).optional(),
    initialChargePhp: z.number().min(0).optional(),
    initialIntervalSec: z.number().int().min(1).optional(),
    subsequentChargePhp: z.number().min(0).optional(),
    subsequentIntervalSec: z.number().int().min(1).optional(),
    connectionFeePhp: z.number().min(0).optional(),
    minimumChargePhp: z.number().min(0).optional(),
    minDurationSec: z.number().int().min(0).optional(),
    subscriberMarkupPct: z.number().min(0).max(300).optional(),
    fixedFeePhp: z.number().min(0).optional(),
    roundingMode: z.enum(['ceil', 'proportional']).optional(),
    taxPercent: z.number().min(0).max(50).optional(),
    enabled: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tariff pattern update', issues: parsed.error.issues });
    return;
  }
  const existing = db.prepare('SELECT * FROM digit_patterns WHERE id = ?').get(id) as
    | {
        id: number;
        rate_name: string;
        call_type: string;
        pattern: string;
        priority: number;
        initial_charge_centavos: number;
        initial_interval_sec: number;
        subsequent_charge_centavos: number;
        subsequent_interval_sec: number;
        connection_fee_centavos: number;
        minimum_charge_centavos: number;
        min_duration_sec: number;
        subscriber_markup_pct: number;
        fixed_fee_centavos: number;
        rounding_mode: string;
        tax_percent: number;
        enabled: number;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Tariff rule not found' });
    return;
  }
  const lockedPat = isRateEntityLocked('pattern', id);
  if (lockedPat.locked) {
    res.status(409).json({
      error: `Cannot edit tariff rule "${existing.rate_name}" because locked billing period${lockedPat.periodCode ? ` (${lockedPat.periodCode})` : ''} charges reference it. Publish a new tariff version instead.`,
    });
    return;
  }
  const d = parsed.data;
  const cleanPattern = d.pattern !== undefined ? d.pattern.trim() : undefined;
  if (cleanPattern !== undefined) {
    const regexCheck = isSafeRegexPattern(cleanPattern);
    if (!regexCheck.ok) {
      res.status(400).json({ error: regexCheck.error || 'Invalid digit pattern syntax.' });
      return;
    }
  }
  db.prepare(
    `UPDATE digit_patterns
     SET rate_name = ?, call_type = ?, pattern = ?, priority = ?,
         initial_charge_centavos = ?, initial_interval_sec = ?,
         subsequent_charge_centavos = ?, subsequent_interval_sec = ?,
         connection_fee_centavos = ?, minimum_charge_centavos = ?, min_duration_sec = ?,
         subscriber_markup_pct = ?, fixed_fee_centavos = ?, rounding_mode = ?, tax_percent = ?, enabled = ?
     WHERE id = ?`
  ).run(
    d.rateName?.trim() || existing.rate_name,
    d.callType ?? existing.call_type,
    cleanPattern || existing.pattern,
    d.priority ?? existing.priority,
    d.initialChargePhp !== undefined ? phpToCentavos(d.initialChargePhp) : existing.initial_charge_centavos,
    d.initialIntervalSec ?? existing.initial_interval_sec,
    d.subsequentChargePhp !== undefined ? phpToCentavos(d.subsequentChargePhp) : existing.subsequent_charge_centavos,
    d.subsequentIntervalSec ?? existing.subsequent_interval_sec,
    d.connectionFeePhp !== undefined ? phpToCentavos(d.connectionFeePhp) : existing.connection_fee_centavos,
    d.minimumChargePhp !== undefined ? phpToCentavos(d.minimumChargePhp) : (existing.minimum_charge_centavos ?? 0),
    d.minDurationSec ?? existing.min_duration_sec,
    d.subscriberMarkupPct ?? existing.subscriber_markup_pct,
    d.fixedFeePhp !== undefined ? phpToCentavos(d.fixedFeePhp) : (existing.fixed_fee_centavos ?? 0),
    d.roundingMode ?? existing.rounding_mode,
    d.taxPercent ?? existing.tax_percent,
    d.enabled !== undefined ? (d.enabled ? 1 : 0) : existing.enabled,
    id
  );
  logAudit(req.user!.username, 'UPDATE_TARIFF_PATTERN', 'digit_patterns', id, `Updated rule ${d.rateName ?? existing.rate_name}`);
  res.json({ ok: true });
});

apiRouter.delete('/tariffs/patterns/:id', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid tariff rule ID' });
    return;
  }
  if (!db.prepare('SELECT id FROM digit_patterns WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'Tariff rule not found' });
    return;
  }
  const lockedPat = isRateEntityLocked('pattern', id);
  if (lockedPat.locked) {
    res.status(409).json({
      error: `Cannot delete tariff rule #${id} because locked billing period${lockedPat.periodCode ? ` (${lockedPat.periodCode})` : ''} charges reference it.`,
    });
    return;
  }
  db.transaction(() => {
    db.prepare('UPDATE call_charges SET digit_pattern_id = NULL WHERE digit_pattern_id = ?').run(id);
    db.prepare('DELETE FROM digit_patterns WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_TARIFF_PATTERN', 'digit_patterns', id, `Deleted tariff rule #${id}`);
  res.json({ deleted: true });
});

const draftPatternInputSchema = z.object({
  rateName: z.string().trim().min(2, 'Rate name must be at least 2 characters.').max(80, 'Rate name must be 80 characters or fewer.'),
  callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE']),
  pattern: z.string().trim().min(1, 'Digit pattern is required.').max(60, 'Digit pattern must be 60 characters or fewer.'),
  priority: z.number().int().min(1).max(999).default(25),
  initialChargeCentavos: z.number().int().min(0),
  initialIntervalSec: z.number().int().min(1),
  subsequentChargeCentavos: z.number().int().min(0),
  subsequentIntervalSec: z.number().int().min(1),
  connectionFeeCentavos: z.number().int().min(0).default(0),
  minimumChargeCentavos: z.number().int().min(0).default(0),
  minDurationSec: z.number().int().min(0).default(0),
  subscriberMarkupPct: z.number().min(0).max(300).default(15),
  fixedFeeCentavos: z.number().int().min(0).default(0),
  roundingMode: z.enum(['ceil', 'proportional']).default('ceil'),
  taxPercent: z.number().min(0).max(50).default(12),
  enabled: z.boolean().default(true),
});

function resolveTrunkAndPlanForCall(
  c: { id?: number; pbx_id: number; trunk_identifier?: string | null; trunk_group_id: number | null },
  syncTrunkGroup = false
): { isPrivateTieTrunk: boolean; effectiveTrunkGroupId: number | null; planId: number | null } {
  let planId: number | null = null;
  let effectiveTrunkGroupId = c.trunk_group_id;
  let isPrivateTieTrunk = false;

  if (c.trunk_identifier && c.trunk_identifier.trim()) {
    const mappedTrunk = db
      .prepare(
        `SELECT tg.id as trunk_group_id, tg.trunk_type, tg.tariff_plan_id
         FROM trunks t
         JOIN trunk_groups tg ON tg.id = t.trunk_group_id
         WHERE t.pbx_id = ? AND UPPER(TRIM(t.trunk_identifier)) = UPPER(TRIM(?))`
      )
      .get(c.pbx_id, c.trunk_identifier) as
      | { trunk_group_id: number; trunk_type: string; tariff_plan_id: number | null }
      | undefined;
    effectiveTrunkGroupId = mappedTrunk?.trunk_group_id ?? null;
    if (syncTrunkGroup && c.id !== undefined && effectiveTrunkGroupId !== c.trunk_group_id) {
      db.prepare('UPDATE logical_calls SET trunk_group_id = ? WHERE id = ?').run(effectiveTrunkGroupId, c.id);
    }
    if (mappedTrunk) {
      isPrivateTieTrunk = mappedTrunk.trunk_type === 'private';
      planId = mappedTrunk.tariff_plan_id ?? null;
    }
  } else if (effectiveTrunkGroupId) {
    const tg = db
      .prepare('SELECT trunk_type, tariff_plan_id FROM trunk_groups WHERE id = ? AND pbx_id = ?')
      .get(effectiveTrunkGroupId, c.pbx_id) as { trunk_type: string; tariff_plan_id: number | null } | undefined;
    if (tg) {
      isPrivateTieTrunk = tg.trunk_type === 'private';
      planId = tg.tariff_plan_id ?? null;
    } else {
      effectiveTrunkGroupId = null;
    }
  }

  if (isPrivateTieTrunk) {
    return { isPrivateTieTrunk: true, effectiveTrunkGroupId, planId: null };
  }

  if (!planId) {
    const pbx = db
      .prepare('SELECT default_tariff_plan_id FROM pbx_systems WHERE id = ?')
      .get(c.pbx_id) as { default_tariff_plan_id: number | null } | undefined;
    planId = pbx?.default_tariff_plan_id ?? null;
  }
  if (!planId) {
    const defPlan = db.prepare('SELECT id FROM tariff_plans WHERE is_default = 1 LIMIT 1').get() as
      | { id: number }
      | undefined;
    planId = defPlan?.id ?? null;
  }

  return { isPrivateTieTrunk: false, effectiveTrunkGroupId, planId };
}

apiRouter.post('/tariffs/impact-preview', requireAuth, requireRole('System Administrator', 'Billing Administrator', 'Auditor'), (req, res) => {
  const schema = z.object({
    tariffPlanId: z.number().int().positive(),
    effectiveFrom: z.string().trim(),
    patterns: z.array(draftPatternInputSchema).min(1).max(100),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff impact preview request' });
    return;
  }
  const { tariffPlanId, effectiveFrom, patterns } = parsed.data;
  if (!isValidIsoDate(effectiveFrom)) {
    res.status(400).json({ error: 'Enter the effective date as YYYY-MM-DD' });
    return;
  }
  const plan = db.prepare('SELECT id, local_calls_free FROM tariff_plans WHERE id = ?').get(tariffPlanId) as
    | { id: number; local_calls_free: number }
    | undefined;
  if (!plan) {
    res.status(404).json({ error: 'Tariff plan not found' });
    return;
  }

  const lockedPeriod = db
    .prepare("SELECT period_code, end_date FROM billing_periods WHERE status = 'locked' AND end_date >= ? ORDER BY end_date DESC LIMIT 1")
    .get(effectiveFrom) as { period_code: string; end_date: string } | undefined;
  if (lockedPeriod) {
    res.json({
      closedPeriod: true,
      lockedUntil: lockedPeriod.end_date,
      changedCalls: 0,
      deltaSubtotalCentavos: 0,
      deltaTotalCentavos: 0,
    });
    return;
  }

  for (const p of patterns) {
    const regexCheck = isSafeRegexPattern(p.pattern);
    if (!regexCheck.ok) {
      res.status(400).json({ error: regexCheck.error || `Invalid digit pattern for ${p.rateName}` });
      return;
    }
  }

  const draftRules: RatingPatternRule[] = patterns.map((p, idx) => ({
    id: idx + 1,
    rateName: p.rateName,
    callType: p.callType,
    pattern: p.pattern.trim(),
    priority: p.priority,
    initialChargeCentavos: p.initialChargeCentavos,
    initialIntervalSec: p.initialIntervalSec,
    subsequentChargeCentavos: p.subsequentChargeCentavos,
    subsequentIntervalSec: p.subsequentIntervalSec,
    subscriberMarkupPct: p.subscriberMarkupPct,
    minDurationSec: p.minDurationSec,
    connectionFeeCentavos: p.connectionFeeCentavos,
    minimumChargeCentavos: p.minimumChargeCentavos,
    fixedFeeCentavos: p.fixedFeeCentavos,
    roundingMode: p.roundingMode,
    timeBand: 'all',
    taxPercent: p.taxPercent,
    enabled: p.enabled,
  }));

  const calls = db
    .prepare(
      `SELECT lc.id, lc.pbx_id, lc.trunk_identifier, lc.trunk_group_id, lc.direction, lc.destination_type, lc.outcome,
              lc.billable_duration_sec, lc.normalized_number, lc.subscriber_charge_centavos, lc.tax_centavos
       FROM logical_calls lc
       LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
       WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         AND lc.direction = 'OUTBOUND'
         AND lc.billing_status = 'RATED'
         AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?`
    )
    .all(effectiveFrom) as Array<{
    id: number;
    pbx_id: number;
    trunk_identifier: string | null;
    trunk_group_id: number | null;
    direction: string;
    destination_type: string;
    outcome: string;
    billable_duration_sec: number;
    normalized_number: string | null;
    subscriber_charge_centavos: number;
    tax_centavos: number;
  }>;

  let changedCalls = 0;
  let deltaSubtotalCentavos = 0;
  let deltaTotalCentavos = 0;

  for (const c of calls) {
    const ctx = resolveTrunkAndPlanForCall(c, false);
    if (ctx.isPrivateTieTrunk || ctx.planId !== tariffPlanId) continue;
    const trace = rateClassifiedCall({
      direction: c.direction,
      destinationType: c.destination_type,
      outcome: c.outcome,
      durationSec: c.billable_duration_sec,
      normalizedDigits: c.normalized_number ?? '',
      patterns: draftRules,
      localCallsFree: Boolean(plan.local_calls_free),
    });
    const oldTotal = c.subscriber_charge_centavos + c.tax_centavos;
    const newTotal = trace.totalSubscriberWithTaxCentavos;
    if (newTotal !== oldTotal || trace.subscriberChargeCentavos !== c.subscriber_charge_centavos) {
      changedCalls++;
      deltaSubtotalCentavos += trace.subscriberChargeCentavos - c.subscriber_charge_centavos;
      deltaTotalCentavos += newTotal - oldTotal;
    }
  }

  res.json({
    closedPeriod: false,
    lockedUntil: null,
    changedCalls,
    deltaSubtotalCentavos,
    deltaTotalCentavos,
  });
});

apiRouter.post('/tariffs/versions', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    tariffPlanId: z.number().int().positive('Please select a valid tariff plan.'),
    effectiveFrom: z.string().trim(),
    note: z.string().trim().max(240, 'Version note must be 240 characters or fewer.').default(''),
    patterns: z.array(draftPatternInputSchema).min(1, 'Include at least one tariff rule.').max(100, 'A tariff version cannot exceed 100 rules.'),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid tariff version payload', issues: parsed.error.issues });
    return;
  }

  const { tariffPlanId, effectiveFrom, note, patterns } = parsed.data;
  if (!isValidIsoDate(effectiveFrom)) {
    res.status(400).json({ error: 'Enter the effective date as YYYY-MM-DD' });
    return;
  }

  const plan = db.prepare('SELECT id, name, local_calls_free FROM tariff_plans WHERE id = ?').get(tariffPlanId) as
    | { id: number; name: string; local_calls_free: number }
    | undefined;
  if (!plan) {
    res.status(404).json({ error: 'Tariff plan not found' });
    return;
  }

  const lockedPeriod = getLockedPeriodForDate(effectiveFrom);
  if (lockedPeriod) {
    res.status(409).json({
      error: `Closed billing period ${lockedPeriod.period_code} cannot be re-priced. Use an open date outside ${lockedPeriod.start_date} to ${lockedPeriod.end_date}.`,
    });
    return;
  }

  for (const p of patterns) {
    const regexCheck = isSafeRegexPattern(p.pattern.trim());
    if (!regexCheck.ok) {
      res.status(400).json({ error: regexCheck.error || `Invalid digit pattern for ${p.rateName}` });
      return;
    }
  }

  const existingActiveSameDate = db
    .prepare(
      'SELECT id, version_name FROM rate_versions WHERE tariff_plan_id = ? AND effective_from = ? AND is_active = 1 ORDER BY id DESC LIMIT 1'
    )
    .get(tariffPlanId, effectiveFrom) as { id: number; version_name: string } | undefined;

  if (existingActiveSameDate) {
    const lockCheck = isRateEntityLocked('version', existingActiveSameDate.id);
    if (lockCheck.locked) {
      res.status(409).json({
        error: `Existing tariff version "${existingActiveSameDate.version_name}" (${effectiveFrom}) is referenced by a locked billing period${lockCheck.periodCode ? ` (${lockCheck.periodCode})` : ''} and cannot be overwritten.`,
      });
      return;
    }
  }

  const todayIso = utcIsoToLocalDate(new Date(), getDefaultControllerTimeZone());
  let versionId = 0;
  let versionName = '';
  let replaced = false;
  let rerated = 0;

  db.transaction(() => {
    const cnt = (
      db.prepare('SELECT COUNT(*) as c FROM rate_versions WHERE tariff_plan_id = ?').get(tariffPlanId) as { c: number }
    ).c;

    if (existingActiveSameDate) {
      replaced = true;
      // Preserve historical rate_version and digit_patterns rows; mark superseded same-date version inactive
      db.prepare('UPDATE rate_versions SET is_active = 0 WHERE tariff_plan_id = ? AND effective_from = ?').run(
        tariffPlanId,
        effectiveFrom
      );
      versionName = `Version ${cnt + 1}`;
    } else {
      versionName = `Version ${cnt + 1}`;
    }

    const ins = db
      .prepare(
        'INSERT INTO rate_versions (tariff_plan_id, version_name, effective_from, is_active, note, created_by) VALUES (?, ?, ?, 1, ?, ?)'
      )
      .run(tariffPlanId, versionName, effectiveFrom, note || 'Tariff update', req.user!.username);
    versionId = Number(ins.lastInsertRowid);

    const insPat = db.prepare(
      `INSERT INTO digit_patterns (
        rate_version_id, rate_name, call_type, pattern, priority,
        initial_charge_centavos, initial_interval_sec, subsequent_charge_centavos, subsequent_interval_sec,
        connection_fee_centavos, minimum_charge_centavos, min_duration_sec, subscriber_markup_pct, fixed_fee_centavos,
        rounding_mode, time_band, tax_percent, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'all', ?, ?)`
    );
    for (const p of patterns) {
      insPat.run(
        versionId,
        p.rateName.trim(),
        p.callType,
        p.pattern.trim(),
        p.priority,
        p.initialChargeCentavos,
        p.initialIntervalSec,
        p.subsequentChargeCentavos,
        p.subsequentIntervalSec,
        p.connectionFeeCentavos,
        p.minimumChargeCentavos,
        p.minDurationSec,
        Math.round(p.subscriberMarkupPct),
        p.fixedFeeCentavos,
        p.roundingMode,
        Math.round(p.taxPercent),
        p.enabled ? 1 : 0
      );
    }

    // Re-rate open-period calls whose resolved effective tariff version on their local business date is now this version
    if (effectiveFrom <= todayIso) {
      const calls = db
        .prepare(
          `SELECT lc.id, lc.pbx_id, lc.started_at, lc.local_business_date, lc.trunk_identifier, lc.trunk_group_id,
                  lc.direction, lc.destination_type, lc.outcome, lc.billable_duration_sec, lc.normalized_number
           FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE ${OPEN_PERIOD_CALL_PREDICATE}
             AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ?`
        )
        .all(effectiveFrom) as Array<{
        id: number;
        pbx_id: number;
        started_at: string;
        local_business_date: string | null;
        trunk_identifier: string | null;
        trunk_group_id: number | null;
        direction: string;
        destination_type: string;
        outcome: string;
        billable_duration_sec: number;
        normalized_number: string | null;
      }>;

      for (const c of calls) {
        const tCtx = resolveTariffContextForCall({
          pbxId: c.pbx_id,
          trunkNumber: c.trunk_identifier,
          trunkGroupId: c.trunk_group_id,
          callStartedAtIso: c.started_at,
          callLocalDate: c.local_business_date,
        });
        if (tCtx.trunkGroupId !== c.trunk_group_id) {
          db.prepare('UPDATE logical_calls SET trunk_group_id = ? WHERE id = ?').run(tCtx.trunkGroupId, c.id);
        }
        if (tCtx.isPrivateTieTrunk) {
          db.prepare(
            "UPDATE logical_calls SET billing_status = 'FREE', base_cost_centavos = 0, subscriber_charge_centavos = 0, tax_centavos = 0 WHERE id = ?"
          ).run(c.id);
          continue;
        }
        if (tCtx.tariffPlanId !== tariffPlanId || tCtx.rateVersionId !== versionId) continue;

        const trace = rateClassifiedCall({
          direction: c.direction,
          destinationType: c.destination_type,
          outcome: c.outcome,
          durationSec: c.billable_duration_sec,
          normalizedDigits: c.normalized_number ?? '',
          patterns: tCtx.patterns,
          localCallsFree: tCtx.localCallsFree,
          missingRateReason: tCtx.missingRateReason,
        });
        db.prepare(
          'UPDATE logical_calls SET billing_status = ?, base_cost_centavos = ?, subscriber_charge_centavos = ?, tax_centavos = ? WHERE id = ?'
        ).run(trace.status, trace.baseSubtotalCentavos, trace.subscriberChargeCentavos, trace.taxCentavos, c.id);
        db.prepare(
          `INSERT INTO call_charges (logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
             base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          c.id,
          tariffPlanId,
          versionId,
          trace.matchedPatternId,
          trace.baseSubtotalCentavos,
          trace.subscriberChargeCentavos,
          trace.taxCentavos,
          JSON.stringify(trace)
        );
        rerated++;
      }
    }
  })();

  logAudit(
    req.user!.username,
    'SAVE_TARIFF_VERSION',
    'rate_versions',
    versionId,
    `${replaced ? 'Superseded & published' : 'Published'} ${versionName} for ${plan.name} (effective ${effectiveFrom}${note ? `: ${note}` : ''}); re-rated ${rerated} open call(s).`
  );
  res.status(201).json({ ok: true, versionId, versionName, replaced, rerated });
});

apiRouter.post('/accounting/periods', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    periodCode: z.string().trim().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Period code must match YYYY-MM (e.g. 2027-01)'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Period code must match YYYY-MM (e.g. 2027-01).' });
    return;
  }
  const { periodCode } = parsed.data;
  if (db.prepare('SELECT id FROM billing_periods WHERE period_code = ?').get(periodCode)) {
    res.status(409).json({ error: `Billing period ${periodCode} already exists.` });
    return;
  }
  const [yearStr, monthStr] = periodCode.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const startDate = `${periodCode}-01`;
  const endDate = `${periodCode}-${String(lastDay).padStart(2, '0')}`;
  let id = 0;
  db.transaction(() => {
    const info = db
      .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, ?, ?, 'open')")
      .run(periodCode, startDate, endDate);
    id = Number(info.lastInsertRowid);
    db.prepare(
      `UPDATE logical_calls
       SET billing_period_id = ?
       WHERE billing_period_id IS NULL
         AND COALESCE(local_business_date, substr(started_at, 1, 10)) >= ?
         AND COALESCE(local_business_date, substr(started_at, 1, 10)) <= ?`
    ).run(id, startDate, endDate);
  })();
  logAudit(req.user!.username, 'CREATE_BILLING_PERIOD', 'billing_periods', id, `Opened billing period ${periodCode} (${startDate} to ${endDate})`);
  res.status(201).json({ id, periodCode, startDate, endDate, status: 'open' });
});

apiRouter.post('/accounting/periods/:id/lock', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid billing period ID' });
    return;
  }
  const period = db.prepare('SELECT id, period_code, start_date, end_date, status FROM billing_periods WHERE id = ?').get(id) as
    | { id: number; period_code: string; start_date: string; end_date: string; status: string }
    | undefined;
  if (!period) {
    res.status(404).json({ error: 'Billing period not found' });
    return;
  }
  if (period.status === 'locked') {
    res.status(409).json({ error: `Billing period ${period.period_code} is already locked.` });
    return;
  }
  db.transaction(() => {
    db.prepare(
      `UPDATE logical_calls
       SET billing_period_id = ?
       WHERE billing_period_id IS NULL
         AND COALESCE(local_business_date, substr(started_at, 1, 10)) >= ?
         AND COALESCE(local_business_date, substr(started_at, 1, 10)) <= ?`
    ).run(id, period.start_date, period.end_date);
    db.prepare("UPDATE billing_periods SET status = 'locked', locked_at = datetime('now'), locked_by = ? WHERE id = ?").run(
      req.user!.username,
      id
    );
  })();
  logAudit(req.user!.username, 'LOCK_BILLING_PERIOD', 'billing_periods', id, `Finalized and locked billing period ${period.period_code}`);
  res.json({ locked: true });
});

apiRouter.post('/accounting/adjustments', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    billingPeriodId: z.number().int().positive('Please select a valid billing period.'),
    departmentId: z.number().int().positive('Please select a valid department.').nullable().optional(),
    amountPhp: z.number().finite('Adjustment amount must be a valid number.').min(-1000000, 'Adjustment amount is below the allowed minimum.').max(1000000, 'Adjustment amount exceeds the allowed maximum.'),
    reason: z.string().trim().min(3, 'Adjustment reason must be at least 3 characters.').max(200, 'Adjustment reason must be 200 characters or fewer.'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid adjustment payload', issues: parsed.error.issues });
    return;
  }
  const period = db.prepare('SELECT status FROM billing_periods WHERE id = ?').get(parsed.data.billingPeriodId) as
    | { status: string }
    | undefined;
  if (!period) {
    res.status(404).json({ error: 'Billing period not found.' });
    return;
  }
  if (period.status === 'locked') {
    res.status(409).json({ error: 'Cannot add adjustment to a locked billing period.' });
    return;
  }
  if (parsed.data.departmentId !== undefined && parsed.data.departmentId !== null) {
    if (!db.prepare('SELECT id FROM departments WHERE id = ?').get(parsed.data.departmentId)) {
      res.status(404).json({ error: 'Selected department not found.' });
      return;
    }
  }
  const info = db
    .prepare(
      'INSERT INTO billing_adjustments (billing_period_id, department_id, amount_centavos, reason, created_by) VALUES (?, ?, ?, ?, ?)'
    )
    .run(
      parsed.data.billingPeriodId,
      parsed.data.departmentId ?? null,
      phpToCentavos(parsed.data.amountPhp),
      parsed.data.reason,
      req.user!.username
    );
  logAudit(req.user!.username, 'CREATE_ADJUSTMENT', 'billing_adjustments', Number(info.lastInsertRowid), parsed.data.reason);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

apiRouter.get('/accounting/chargeback', requireAuth, (req, res) => {
  let periodRow:
    | { id: number; period_code: string; start_date: string; end_date: string; status: string; locked_at: string | null; locked_by: string | null }
    | undefined;

  if (req.query.periodId !== undefined && req.query.periodId !== '') {
    const periodId = parsePositiveInt(req.query.periodId);
    if (!periodId) {
      res.status(400).json({ error: 'Invalid periodId query parameter.' });
      return;
    }
    periodRow = db.prepare('SELECT * FROM billing_periods WHERE id = ?').get(periodId) as typeof periodRow;
    if (!periodRow) {
      res.status(404).json({ error: 'Billing period not found.' });
      return;
    }
  } else {
    periodRow = db.prepare("SELECT * FROM billing_periods ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, period_code DESC LIMIT 1").get() as typeof periodRow;
  }

  if (!periodRow) {
    res.json({ period: null, rows: [], adjustments: [], unallocatedAdjustmentCentavos: 0, totals: null });
    return;
  }

  const deptScope = getDepartmentScope(req.user);
  const deptWhere = deptScope.scoped
    ? deptScope.departmentId
      ? 'WHERE d.id = ?'
      : 'WHERE 1 = 0'
    : '';
  const deptParams = deptScope.scoped && deptScope.departmentId ? [deptScope.departmentId] : [];

  const rows = db
    .prepare(
      `SELECT d.id as departmentId,
              d.name as departmentName,
              d.division as division,
              MAX(cc.code) as costCenterCode,
              COUNT(lc.id) as totalCalls,
              COALESCE(SUM(CASE WHEN lc.billing_status = 'RATED' THEN 1 ELSE 0 END), 0) as billableCalls,
              COALESCE(SUM(CASE WHEN lc.billing_status = 'RATED' THEN lc.billable_duration_sec ELSE 0 END), 0) as durationSec,
              COALESCE(SUM(lc.total_duration_sec), 0) as totalDurationSec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as subscriberChargeCentavos,
              COALESCE(SUM(lc.tax_centavos), 0) as taxCentavos,
              COALESCE(SUM(CASE WHEN lc.destination_type = 'LOCAL' THEN lc.subscriber_charge_centavos ELSE 0 END), 0) as localCentavos,
              COALESCE(SUM(CASE WHEN lc.destination_type = 'NDD' THEN lc.subscriber_charge_centavos ELSE 0 END), 0) as nddCentavos,
              COALESCE(SUM(CASE WHEN lc.destination_type = 'MOBILE' THEN lc.subscriber_charge_centavos ELSE 0 END), 0) as mobileCentavos,
              COALESCE(SUM(CASE WHEN lc.destination_type = 'IDD' THEN lc.subscriber_charge_centavos ELSE 0 END), 0) as iddCentavos,
              COALESCE((
                SELECT SUM(ba.amount_centavos)
                FROM billing_adjustments ba
                WHERE ba.billing_period_id = ? AND ba.department_id = d.id
              ), 0) as adjustmentCentavos
       FROM departments d
       LEFT JOIN cost_centers cc ON cc.department_id = d.id
       LEFT JOIN logical_calls lc ON lc.department_id = d.id
         AND (lc.billing_period_id = ? OR (lc.billing_period_id IS NULL AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?))
       ${deptWhere}
       GROUP BY d.id
       ORDER BY subscriberChargeCentavos DESC, d.name ASC`
    )
    .all(periodRow.id, periodRow.id, periodRow.start_date, periodRow.end_date, ...deptParams) as Array<{
    departmentId: number;
    departmentName: string;
    division: string;
    costCenterCode: string | null;
    totalCalls: number;
    billableCalls: number;
    durationSec: number;
    totalDurationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
    localCentavos: number;
    nddCentavos: number;
    mobileCentavos: number;
    iddCentavos: number;
    adjustmentCentavos: number;
  }>;

  const catSqlWhere = deptScope.scoped
    ? deptScope.departmentId
      ? 'AND lc.department_id = ?'
      : 'AND 1 = 0'
    : '';
  const catRows = db
    .prepare(
      `SELECT lc.department_id as departmentId,
              lc.destination_type as callType,
              COUNT(lc.id) as calls,
              COALESCE(SUM(lc.billable_duration_sec), 0) as durationSec,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as subscriberChargeCentavos,
              COALESCE(SUM(lc.tax_centavos), 0) as taxCentavos
       FROM logical_calls lc
       WHERE lc.department_id IS NOT NULL
         AND lc.billing_status = 'RATED'
         AND (lc.billing_period_id = ? OR (lc.billing_period_id IS NULL AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?))
         ${catSqlWhere}
       GROUP BY lc.department_id, lc.destination_type
       ORDER BY subscriberChargeCentavos DESC, calls DESC`
    )
    .all(periodRow.id, periodRow.start_date, periodRow.end_date, ...deptParams) as Array<{
    departmentId: number;
    callType: string;
    calls: number;
    durationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    taxCentavos: number;
  }>;

  const categoriesByDept = new Map<number, typeof catRows>();
  for (const cr of catRows) {
    const list = categoriesByDept.get(cr.departmentId) ?? [];
    list.push(cr);
    categoriesByDept.set(cr.departmentId, list);
  }

  const adjSqlWhere = deptScope.scoped
    ? deptScope.departmentId
      ? 'AND ba.department_id = ?'
      : 'AND 1 = 0'
    : '';
  const periodAdjustments = db
    .prepare(
      `SELECT ba.*, bp.period_code, d.name as department_name
       FROM billing_adjustments ba
       JOIN billing_periods bp ON bp.id = ba.billing_period_id
       LEFT JOIN departments d ON d.id = ba.department_id
       WHERE ba.billing_period_id = ?
       ${adjSqlWhere}
       ORDER BY ba.id DESC`
    )
    .all(periodRow.id, ...deptParams);

  const mapped = rows.map((r) => ({
    ...r,
    totalDueCentavos: r.subscriberChargeCentavos + r.taxCentavos + r.adjustmentCentavos,
    categories: categoriesByDept.get(r.departmentId) ?? [],
  }));

  const unallocatedRow = !deptScope.scoped
    ? (db
        .prepare(
          'SELECT COALESCE(SUM(amount_centavos), 0) as amt FROM billing_adjustments WHERE billing_period_id = ? AND department_id IS NULL'
        )
        .get(periodRow.id) as { amt: number })
    : { amt: 0 };

  const totals = mapped.reduce(
    (acc, r) => ({
      totalCalls: acc.totalCalls + r.totalCalls,
      billableCalls: acc.billableCalls + r.billableCalls,
      durationSec: acc.durationSec + r.durationSec,
      baseCostCentavos: acc.baseCostCentavos + r.baseCostCentavos,
      subscriberChargeCentavos: acc.subscriberChargeCentavos + r.subscriberChargeCentavos,
      taxCentavos: acc.taxCentavos + r.taxCentavos,
      adjustmentCentavos: acc.adjustmentCentavos + r.adjustmentCentavos,
      totalDueCentavos: acc.totalDueCentavos + r.totalDueCentavos,
    }),
    {
      totalCalls: 0,
      billableCalls: 0,
      durationSec: 0,
      baseCostCentavos: 0,
      subscriberChargeCentavos: 0,
      taxCentavos: 0,
      adjustmentCentavos: 0,
      totalDueCentavos: unallocatedRow.amt,
    }
  );

  res.json({
    period: periodRow,
    rows: mapped,
    adjustments: periodAdjustments,
    unallocatedAdjustmentCentavos: unallocatedRow.amt,
    totals,
  });
});

apiRouter.post('/accounting/markup-preview', requireAuth, (req, res) => {
  const schema = z.object({
    periodId: z.number().int().positive('Billing period ID must be a positive integer.').optional(),
    callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD']),
    newMarkupPct: z.number().min(0, 'Markup percentage cannot be negative.').max(300, 'Markup percentage cannot exceed 300%.'),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid markup preview request', issues: parsed.error.issues });
    return;
  }

  const { periodId, callType, newMarkupPct } = parsed.data;
  const periodRow = (
    periodId
      ? db.prepare('SELECT * FROM billing_periods WHERE id = ?').get(periodId)
      : db.prepare("SELECT * FROM billing_periods ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, period_code DESC LIMIT 1").get()
  ) as
    | { id: number; period_code: string; start_date: string; end_date: string; status: string }
    | undefined;

  if (!periodRow) {
    res.status(404).json({ error: 'Billing period not found.' });
    return;
  }

  const activePattern = db
    .prepare(
      `SELECT dp.subscriber_markup_pct, dp.tax_percent
       FROM digit_patterns dp
       JOIN rate_versions rv ON rv.id = dp.rate_version_id AND rv.is_active = 1
       JOIN tariff_plans tp ON tp.id = rv.tariff_plan_id
       WHERE dp.call_type = ? AND dp.enabled = 1
       ORDER BY tp.is_default DESC, dp.priority DESC, dp.id ASC
       LIMIT 1`
    )
    .get(callType) as { subscriber_markup_pct: number; tax_percent: number } | undefined;

  const deptScope = getDepartmentScope(req.user);
  const deptWhere = deptScope.scoped
    ? deptScope.departmentId
      ? 'AND lc.department_id = ?'
      : 'AND 1 = 0'
    : '';
  const deptParams = deptScope.scoped && deptScope.departmentId ? [deptScope.departmentId] : [];

  const calls = db
    .prepare(
      `SELECT lc.id, lc.base_cost_centavos, lc.subscriber_charge_centavos, lc.tax_centavos,
              COALESCE(dp.tax_percent, tp.tax_percent, ?) as tax_percent,
              COALESCE(dp.fixed_fee_centavos, 0) as fixed_fee_centavos
       FROM logical_calls lc
       LEFT JOIN (
         SELECT cc1.logical_call_id, cc1.digit_pattern_id, cc1.tariff_plan_id
         FROM call_charges cc1
         WHERE cc1.id = (SELECT MAX(cc2.id) FROM call_charges cc2 WHERE cc2.logical_call_id = cc1.logical_call_id)
       ) cc ON cc.logical_call_id = lc.id
       LEFT JOIN digit_patterns dp ON dp.id = cc.digit_pattern_id
       LEFT JOIN tariff_plans tp ON tp.id = cc.tariff_plan_id
       WHERE lc.billing_status = 'RATED'
         AND lc.destination_type = ?
         AND (lc.billing_period_id = ? OR (lc.billing_period_id IS NULL AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?))
         ${deptWhere}`
    )
    .all(
      activePattern?.tax_percent ?? 12,
      callType,
      periodRow.id,
      periodRow.start_date,
      periodRow.end_date,
      ...deptParams
    ) as Array<{
    id: number;
    base_cost_centavos: number;
    subscriber_charge_centavos: number;
    tax_centavos: number;
    tax_percent: number;
    fixed_fee_centavos: number;
  }>;

  let currentSubtotalCentavos = 0;
  let currentTaxCentavos = 0;
  let projectedSubtotalCentavos = 0;
  let projectedTaxCentavos = 0;

  for (const c of calls) {
    currentSubtotalCentavos += c.subscriber_charge_centavos;
    currentTaxCentavos += c.tax_centavos;
    const nextSub = c.base_cost_centavos + roundPercentHalfUp(c.base_cost_centavos, newMarkupPct) + c.fixed_fee_centavos;
    const nextTax = roundPercentHalfUp(nextSub, c.tax_percent);
    projectedSubtotalCentavos += nextSub;
    projectedTaxCentavos += nextTax;
  }

  const currentTotalCentavos = currentSubtotalCentavos + currentTaxCentavos;
  const projectedTotalCentavos = projectedSubtotalCentavos + projectedTaxCentavos;

  res.json({
    periodId: periodRow.id,
    periodCode: periodRow.period_code,
    periodStatus: periodRow.status,
    callType,
    callCount: calls.length,
    currentMarkupPct: activePattern?.subscriber_markup_pct ?? 15,
    newMarkupPct,
    currentSubtotalCentavos,
    currentTaxCentavos,
    currentTotalCentavos,
    projectedSubtotalCentavos,
    projectedTaxCentavos,
    projectedTotalCentavos,
    deltaSubtotalCentavos: projectedSubtotalCentavos - currentSubtotalCentavos,
    deltaTotalCentavos: projectedTotalCentavos - currentTotalCentavos,
  });
});

apiRouter.post('/accounting/apply-markup', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    periodId: z.number().int().positive('Billing period ID must be a positive integer.').optional(),
    callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD']),
    newMarkupPct: z.number().min(0, 'Markup percentage cannot be negative.').max(300, 'Markup percentage cannot exceed 300%.'),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid markup update request', issues: parsed.error.issues });
    return;
  }

  const { periodId, callType, newMarkupPct } = parsed.data;
  let periodRow:
    | { id: number; period_code: string; start_date: string; end_date: string; status: string }
    | undefined;
  if (periodId) {
    periodRow = db
      .prepare('SELECT id, period_code, start_date, end_date, status FROM billing_periods WHERE id = ?')
      .get(periodId) as typeof periodRow;
    if (!periodRow) {
      res.status(404).json({ error: 'Billing period not found.' });
      return;
    }
    if (periodRow.status === 'locked') {
      res.status(409).json({ error: `Billing period ${periodRow.period_code} is locked. Locked periods cannot be re-rated.` });
      return;
    }
  }

  const callsSql = periodRow
    ? `SELECT lc.id, lc.pbx_id, lc.started_at, lc.local_business_date, lc.direction, lc.destination_type, lc.outcome,
              lc.billable_duration_sec, lc.normalized_number, lc.trunk_identifier, lc.trunk_group_id
       FROM logical_calls lc
       LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
       WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         AND lc.billing_status = 'RATED'
         AND lc.destination_type = ?
         AND (lc.billing_period_id = ? OR (lc.billing_period_id IS NULL AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?))`
    : `SELECT lc.id, lc.pbx_id, lc.started_at, lc.local_business_date, lc.direction, lc.destination_type, lc.outcome,
              lc.billable_duration_sec, lc.normalized_number, lc.trunk_identifier, lc.trunk_group_id
       FROM logical_calls lc
       LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
       WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         AND lc.billing_status = 'RATED'
         AND lc.destination_type = ?`;

  const calls = (
    periodRow
      ? db.prepare(callsSql).all(callType, periodRow.id, periodRow.start_date, periodRow.end_date)
      : db.prepare(callsSql).all(callType)
  ) as Array<{
    id: number;
    pbx_id: number;
    started_at: string;
    local_business_date: string | null;
    direction: string;
    destination_type: string;
    outcome: string;
    billable_duration_sec: number;
    normalized_number: string | null;
    trunk_identifier: string | null;
    trunk_group_id: number | null;
  }>;

  let patternsUpdated = 0;
  let rerated = 0;
  db.transaction(() => {
    const activeVers = db
      .prepare('SELECT id FROM rate_versions WHERE is_active = 1')
      .all() as Array<{ id: number }>;
    for (const rv of activeVers) {
      if (isRateEntityLocked('version', rv.id).locked) continue;
      const upd = db
        .prepare('UPDATE digit_patterns SET subscriber_markup_pct = ? WHERE call_type = ? AND rate_version_id = ?')
        .run(newMarkupPct, callType, rv.id);
      patternsUpdated += upd.changes;
    }

    for (const c of calls) {
      const tCtx = resolveTariffContextForCall({
        pbxId: c.pbx_id,
        trunkNumber: c.trunk_identifier,
        trunkGroupId: c.trunk_group_id,
        callStartedAtIso: c.started_at,
        callLocalDate: c.local_business_date,
      });
      if (tCtx.trunkGroupId !== c.trunk_group_id) {
        db.prepare('UPDATE logical_calls SET trunk_group_id = ? WHERE id = ?').run(tCtx.trunkGroupId, c.id);
      }
      if (tCtx.isPrivateTieTrunk) {
        db.prepare(
          "UPDATE logical_calls SET billing_status = 'FREE', base_cost_centavos = 0, subscriber_charge_centavos = 0, tax_centavos = 0 WHERE id = ?"
        ).run(c.id);
        continue;
      }
      if (!tCtx.tariffPlanId || !tCtx.rateVersionId) continue;

      const patternsToApply = isRateEntityLocked('version', tCtx.rateVersionId).locked
        ? tCtx.patterns.map((p) => (p.callType === callType ? { ...p, subscriberMarkupPct: newMarkupPct } : p))
        : tCtx.patterns;

      const trace = rateClassifiedCall({
        direction: c.direction,
        destinationType: c.destination_type,
        outcome: c.outcome,
        durationSec: c.billable_duration_sec,
        normalizedDigits: c.normalized_number ?? '',
        patterns: patternsToApply,
        localCallsFree: tCtx.localCallsFree,
        missingRateReason: tCtx.missingRateReason,
      });

      db.prepare(
        'UPDATE logical_calls SET billing_status = ?, base_cost_centavos = ?, subscriber_charge_centavos = ?, tax_centavos = ? WHERE id = ?'
      ).run(trace.status, trace.baseSubtotalCentavos, trace.subscriberChargeCentavos, trace.taxCentavos, c.id);

      db.prepare(
        `INSERT INTO call_charges (logical_call_id, tariff_plan_id, rate_version_id, digit_pattern_id,
           base_cost_centavos, subscriber_charge_centavos, tax_centavos, trace_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        c.id,
        tCtx.tariffPlanId,
        tCtx.rateVersionId,
        trace.matchedPatternId,
        trace.baseSubtotalCentavos,
        trace.subscriberChargeCentavos,
        trace.taxCentavos,
        JSON.stringify(trace)
      );
      rerated++;
    }
  })();

  logAudit(
    req.user!.username,
    'APPLY_MARKUP',
    'digit_patterns',
    null,
    `Set ${callType} markup to ${newMarkupPct}% (${patternsUpdated} rule(s) updated, ${rerated} open-period call(s) re-rated).`
  );
  res.json({ ok: true, callType, newMarkupPct, patternsUpdated, rerated });
});

// Call Volume Trends: hourly & per-extension aggregations with billable vs non-billable splits
apiRouter.get('/accounting/volume-trends', requireAuth, (req, res) => {
  type PeriodRow = {
    id: number;
    period_code: string;
    start_date: string;
    end_date: string;
    status: string;
    locked_at: string | null;
    locked_by: string | null;
  };
  let periodRow: PeriodRow | undefined;

  if (req.query.periodId !== undefined && req.query.periodId !== '') {
    const periodId = parsePositiveInt(req.query.periodId);
    if (!periodId) {
      res.status(400).json({ error: 'Invalid periodId query parameter.' });
      return;
    }
    periodRow = db.prepare('SELECT * FROM billing_periods WHERE id = ?').get(periodId) as PeriodRow | undefined;
    if (!periodRow) {
      res.status(404).json({ error: 'Billing period not found.' });
      return;
    }
  } else {
    periodRow = db
      .prepare(
        "SELECT * FROM billing_periods ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, period_code DESC LIMIT 1"
      )
      .get() as PeriodRow | undefined;
  }

  for (const key of ['departmentId', 'extension', 'metric'] as const) {
    if (req.query[key] !== undefined && typeof req.query[key] !== 'string') {
      res.status(400).json({ error: 'Supply a single department, extension, and metric.' });
      return;
    }
  }

  const rawMetric =
    typeof req.query.metric === 'string' && req.query.metric.trim() !== ''
      ? req.query.metric.trim().toLowerCase()
      : 'calls';
  if (rawMetric !== 'calls' && rawMetric !== 'minutes' && rawMetric !== 'charge') {
    res.status(400).json({ error: 'Invalid metric query parameter (expected calls, minutes, or charge).' });
    return;
  }
  const activeMetric: 'calls' | 'minutes' | 'charge' = rawMetric;

  const rawExt = typeof req.query.extension === 'string' ? req.query.extension.trim() : '';
  if (rawExt.length > 64) {
    res.status(400).json({ error: 'Invalid extension query parameter.' });
    return;
  }
  const activeExtension = rawExt !== '' ? rawExt : null;

  const deptScope = getDepartmentScope(req.user);
  let activeDeptId: number | 'unassigned' | null = null;
  const rawDeptParam = typeof req.query.departmentId === 'string' ? req.query.departmentId.trim() : '';
  const where: string[] = [];
  const params: unknown[] = [];

  if (deptScope.scoped) {
    if (!deptScope.departmentId) {
      where.push('1 = 0');
    } else {
      if (rawDeptParam !== '' && rawDeptParam !== String(deptScope.departmentId)) {
        res.status(403).json({ error: 'Access denied for the requested department.' });
        return;
      }
      activeDeptId = deptScope.departmentId;
      where.push('lc.department_id = ?');
      params.push(deptScope.departmentId);
    }
  } else if (rawDeptParam !== '') {
    if (rawDeptParam === 'unassigned') {
      activeDeptId = 'unassigned';
      where.push('lc.department_id IS NULL');
    } else {
      const parsedDeptId = parsePositiveInt(rawDeptParam);
      if (!parsedDeptId) {
        res.status(400).json({ error: 'Invalid departmentId query parameter.' });
        return;
      }
      activeDeptId = parsedDeptId;
      where.push('lc.department_id = ?');
      params.push(parsedDeptId);
    }
  }

  if (!periodRow) {
    res.json({
      period: null,
      filters: { departmentId: activeDeptId, extension: activeExtension, metric: activeMetric },
      summary: {
        totalCalls: 0,
        billableCalls: 0,
        answeredCalls: 0,
        unansweredCalls: 0,
        totalDurationSec: 0,
        billableDurationSec: 0,
        nonBillableDurationSec: 0,
        baseCostCentavos: 0,
        subscriberChargeCentavos: 0,
        billableChargeCentavos: 0,
        nonBillableChargeCentavos: 0,
        activeExtensions: 0,
        peakHour: null,
        peakHourCalls: 0,
        peakHourValue: 0,
        busiestExtension: null,
        busiestExtensionCalls: 0,
        busiestExtensionValue: 0,
      },
      topSeries: [],
      hourly: [],
      extensions: [],
    });
    return;
  }

  where.unshift(
    '(lc.billing_period_id = ? OR (lc.billing_period_id IS NULL AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) >= ? AND COALESCE(lc.local_business_date, substr(lc.started_at, 1, 10)) <= ?))'
  );
  params.unshift(periodRow.id, periodRow.start_date, periodRow.end_date);

  const pbxTzRows = db
    .prepare(
      `SELECT p.id,
              COALESCE(NULLIF(TRIM(p.timezone), ''), NULLIF(TRIM(s.timezone), ''), NULLIF(TRIM(e.timezone), ''), 'Asia/Manila') as effective_timezone
       FROM pbx_systems p
       LEFT JOIN sites s ON s.id = p.site_id
       LEFT JOIN enterprises e ON e.id = s.enterprise_id`
    )
    .all() as Array<{ id: number; effective_timezone: string }>;
  const tzByPbx = new Map<number, string>();
  for (const row of pbxTzRows) {
    tzByPbx.set(row.id, isValidIanaTimeZone(row.effective_timezone) ? row.effective_timezone : 'Asia/Manila');
  }

  const periodIsOpen = periodRow.status === 'open';
  const callRows = db
    .prepare(
      `SELECT lc.id,
              lc.pbx_id,
              lc.started_at,
              COALESCE(NULLIF(TRIM(lc.extension_number), ''), 'Unassigned') as extension,
              lc.employee_id,
              lc.department_id,
              emp.full_name as employee_name,
              ext.label as ext_label,
              dep.name as department_name,
              lc.billing_status,
              lc.outcome,
              lc.total_duration_sec,
              lc.billable_duration_sec,
              lc.base_cost_centavos,
              lc.subscriber_charge_centavos
       FROM logical_calls lc
       LEFT JOIN extensions ext ON ext.pbx_id = lc.pbx_id AND ext.extension_number = lc.extension_number
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments dep ON dep.id = lc.department_id
       WHERE ${where.join(' AND ')}`
    )
    .all(...params) as Array<{
    id: number;
    pbx_id: number;
    started_at: string;
    extension: string;
    employee_id: number | null;
    department_id: number | null;
    employee_name: string | null;
    ext_label: string | null;
    department_name: string | null;
    billing_status: string;
    outcome: string;
    total_duration_sec: number;
    billable_duration_sec: number;
    base_cost_centavos: number;
    subscriber_charge_centavos: number;
  }>;

  type ExtAgg = {
    extension: string;
    empIds: Set<number>;
    pbxIds: Set<number>;
    deptIds: Set<number>;
    singleLabel: string | null;
    singleDept: string;
    totalCalls: number;
    billableCalls: number;
    answeredCalls: number;
    unansweredCalls: number;
    totalDurationSec: number;
    billableDurationSec: number;
    nonBillableDurationSec: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
    hourMetric: number[];
  };

  const extMap = new Map<string, ExtAgg>();
  const callHours: Array<{ row: (typeof callRows)[number]; hour: number }> = [];

  for (const row of callRows) {
    const tz = tzByPbx.get(row.pbx_id) ?? 'Asia/Manila';
    const { hour } = utcIsoToLocalDateHour(row.started_at, tz);
    const safeHour = hour >= 0 && hour <= 23 ? hour : 0;
    callHours.push({ row, hour: safeHour });

    const isBillable = row.billing_status === 'RATED';
    const isAnswered = row.outcome === 'ANSWERED';
    const billedSec = isBillable ? row.billable_duration_sec : 0;
    const nonBilledSec = Math.max(0, row.total_duration_sec - billedSec);
    const metricAdd =
      activeMetric === 'minutes'
        ? row.total_duration_sec
        : activeMetric === 'charge'
          ? row.subscriber_charge_centavos
          : 1;

    let agg = extMap.get(row.extension);
    if (!agg) {
      agg = {
        extension: row.extension,
        empIds: new Set(),
        pbxIds: new Set(),
        deptIds: new Set(),
        singleLabel: null,
        singleDept: 'Unassigned',
        totalCalls: 0,
        billableCalls: 0,
        answeredCalls: 0,
        unansweredCalls: 0,
        totalDurationSec: 0,
        billableDurationSec: 0,
        nonBillableDurationSec: 0,
        baseCostCentavos: 0,
        subscriberChargeCentavos: 0,
        hourMetric: new Array<number>(24).fill(0),
      };
      extMap.set(row.extension, agg);
    }
    agg.empIds.add(row.employee_id ?? -1);
    agg.pbxIds.add(row.pbx_id);
    agg.deptIds.add(row.department_id ?? -1);
    const candidateLabel = (row.employee_name ?? (periodIsOpen ? row.ext_label : null) ?? '').trim();
    if (candidateLabel && !agg.singleLabel) agg.singleLabel = candidateLabel;
    if (row.department_name) agg.singleDept = row.department_name;
    agg.totalCalls += 1;
    if (isBillable) agg.billableCalls += 1;
    if (isAnswered) agg.answeredCalls += 1;
    else agg.unansweredCalls += 1;
    agg.totalDurationSec += row.total_duration_sec;
    agg.billableDurationSec += billedSec;
    agg.nonBillableDurationSec += nonBilledSec;
    agg.baseCostCentavos += row.base_cost_centavos;
    agg.subscriberChargeCentavos += row.subscriber_charge_centavos;
    agg.hourMetric[safeHour] += metricAdd;
  }

  const extensions = Array.from(extMap.values())
    .map((agg) => {
      let peakHour: number | null = null;
      let peakVal = 0;
      for (let h = 0; h < 24; h++) {
        if (agg.hourMetric[h] > peakVal) {
          peakVal = agg.hourMetric[h];
          peakHour = h;
        }
      }
      const label =
        agg.empIds.size > 1
          ? 'Multiple owners'
          : agg.pbxIds.size > 1 && agg.empIds.size === 1 && agg.empIds.has(-1)
            ? 'Multiple controllers'
            : agg.singleLabel;
      const departmentName = agg.deptIds.size > 1 ? 'Multiple departments' : agg.singleDept;
      return {
        extension: agg.extension,
        label,
        departmentName,
        totalCalls: agg.totalCalls,
        billableCalls: agg.billableCalls,
        answeredCalls: agg.answeredCalls,
        unansweredCalls: agg.unansweredCalls,
        totalDurationSec: agg.totalDurationSec,
        billableDurationSec: agg.billableDurationSec,
        nonBillableDurationSec: agg.nonBillableDurationSec,
        durationMinutes: agg.totalDurationSec / 60,
        baseCostCentavos: agg.baseCostCentavos,
        subscriberChargeCentavos: agg.subscriberChargeCentavos,
        subscriberChargePhp: Math.round(agg.subscriberChargeCentavos) / 100,
        peakHour,
      };
    })
    .sort((a, b) => {
      if (activeMetric === 'minutes') {
        return (
          b.totalDurationSec - a.totalDurationSec ||
          b.totalCalls - a.totalCalls ||
          b.subscriberChargeCentavos - a.subscriberChargeCentavos ||
          a.extension.localeCompare(b.extension)
        );
      }
      if (activeMetric === 'charge') {
        return (
          b.subscriberChargeCentavos - a.subscriberChargeCentavos ||
          b.totalDurationSec - a.totalDurationSec ||
          b.totalCalls - a.totalCalls ||
          a.extension.localeCompare(b.extension)
        );
      }
      return (
        b.totalCalls - a.totalCalls ||
        b.subscriberChargeCentavos - a.subscriberChargeCentavos ||
        a.extension.localeCompare(b.extension)
      );
    });

  const seriesSource =
    activeExtension !== null ? extensions.filter((e) => e.extension === activeExtension) : extensions.slice(0, 5);
  const extKeyMap = new Map<string, string>();
  const topSeries = seriesSource.map((item, idx) => {
    const key = `ext_${idx}`;
    extKeyMap.set(item.extension, key);
    return {
      key,
      extension: item.extension,
      label: item.label,
      totalCalls: item.totalCalls,
      totalDurationSec: item.totalDurationSec,
      subscriberChargeCentavos: item.subscriberChargeCentavos,
    };
  });

  const hasOtherSeries = activeExtension === null && extensions.length > 5;
  if (hasOtherSeries) {
    const otherSlice = extensions.slice(5);
    const otherCalls = otherSlice.reduce((sum, e) => sum + e.totalCalls, 0);
    if (otherCalls > 0) {
      topSeries.push({
        key: 'ext_other',
        extension: 'Other',
        label: `${otherSlice.length} other extension(s)`,
        totalCalls: otherCalls,
        totalDurationSec: otherSlice.reduce((sum, e) => sum + e.totalDurationSec, 0),
        subscriberChargeCentavos: otherSlice.reduce((sum, e) => sum + e.subscriberChargeCentavos, 0),
      });
    }
  }

  const hourly: Array<Record<string, number | string>> = Array.from({ length: 24 }, (_, hour) => {
    const bucket: Record<string, number | string> = {
      hour,
      label: `${String(hour).padStart(2, '0')}:00`,
      totalCalls: 0,
      billableCalls: 0,
      nonBillableCalls: 0,
      answeredCalls: 0,
      unansweredCalls: 0,
      totalDurationSec: 0,
      durationMinutes: 0,
      billableDurationSec: 0,
      nonBillableDurationSec: 0,
      billableDurationMinutes: 0,
      nonBillableDurationMinutes: 0,
      baseCostCentavos: 0,
      subscriberChargeCentavos: 0,
      subscriberChargePhp: 0,
      billableChargeCentavos: 0,
      nonBillableChargeCentavos: 0,
      billableChargePhp: 0,
      nonBillableChargePhp: 0,
    };
    for (const s of topSeries) {
      bucket[s.key] = 0;
      bucket[`${s.key}_min`] = 0;
      bucket[`${s.key}_php`] = 0;
    }
    return bucket;
  });

  const rawExtByHour = Array.from(
    { length: 24 },
    () => new Map<string, { calls: number; durationSec: number; chargeCentavos: number }>()
  );

  for (const { row, hour } of callHours) {
    if (activeExtension !== null && row.extension !== activeExtension) continue;
    const isBillable = row.billing_status === 'RATED';
    const billedSec = isBillable ? row.billable_duration_sec : 0;
    const nonBilledSec = Math.max(0, row.total_duration_sec - billedSec);
    const b = hourly[hour];
    b.totalCalls = Number(b.totalCalls) + 1;
    if (isBillable) b.billableCalls = Number(b.billableCalls) + 1;
    else b.nonBillableCalls = Number(b.nonBillableCalls) + 1;
    if (row.outcome === 'ANSWERED') b.answeredCalls = Number(b.answeredCalls) + 1;
    else b.unansweredCalls = Number(b.unansweredCalls) + 1;
    b.totalDurationSec = Number(b.totalDurationSec) + row.total_duration_sec;
    b.billableDurationSec = Number(b.billableDurationSec) + billedSec;
    b.nonBillableDurationSec = Number(b.nonBillableDurationSec) + nonBilledSec;
    b.baseCostCentavos = Number(b.baseCostCentavos) + row.base_cost_centavos;
    b.subscriberChargeCentavos = Number(b.subscriberChargeCentavos) + row.subscriber_charge_centavos;
    if (isBillable) b.billableChargeCentavos = Number(b.billableChargeCentavos) + row.subscriber_charge_centavos;
    else b.nonBillableChargeCentavos = Number(b.nonBillableChargeCentavos) + row.subscriber_charge_centavos;

    const key = extKeyMap.get(row.extension) ?? (hasOtherSeries ? 'ext_other' : null);
    if (key) {
      const m = rawExtByHour[hour];
      const cur = m.get(key) ?? { calls: 0, durationSec: 0, chargeCentavos: 0 };
      cur.calls += 1;
      cur.durationSec += row.total_duration_sec;
      cur.chargeCentavos += row.subscriber_charge_centavos;
      m.set(key, cur);
    }
  }

  let totalCalls = 0;
  let billableCalls = 0;
  let answeredCalls = 0;
  let unansweredCalls = 0;
  let totalDurationSec = 0;
  let billableDurationSec = 0;
  let nonBillableDurationSec = 0;
  let baseCostCentavos = 0;
  let subscriberChargeCentavos = 0;
  let billableChargeCentavos = 0;
  let nonBillableChargeCentavos = 0;
  let peakHour: number | null = null;
  let peakHourCalls = 0;
  let peakHourValue = 0;

  for (let hour = 0; hour < 24; hour++) {
    const b = hourly[hour];
    b.durationMinutes = Number(b.totalDurationSec) / 60;
    b.billableDurationMinutes = Number(b.billableDurationSec) / 60;
    b.nonBillableDurationMinutes = Number(b.nonBillableDurationSec) / 60;
    b.subscriberChargePhp = Math.round(Number(b.subscriberChargeCentavos)) / 100;
    b.billableChargePhp = Math.round(Number(b.billableChargeCentavos)) / 100;
    b.nonBillableChargePhp = Math.round(Number(b.nonBillableChargeCentavos)) / 100;
    for (const [key, tot] of rawExtByHour[hour]) {
      b[key] = tot.calls;
      b[`${key}_min`] = tot.durationSec / 60;
      b[`${key}_php`] = Math.round(tot.chargeCentavos) / 100;
    }

    const calls = Number(b.totalCalls);
    const dur = Number(b.totalDurationSec);
    const charge = Number(b.subscriberChargeCentavos);
    totalCalls += calls;
    billableCalls += Number(b.billableCalls);
    answeredCalls += Number(b.answeredCalls);
    unansweredCalls += Number(b.unansweredCalls);
    totalDurationSec += dur;
    billableDurationSec += Number(b.billableDurationSec);
    nonBillableDurationSec += Number(b.nonBillableDurationSec);
    baseCostCentavos += Number(b.baseCostCentavos);
    subscriberChargeCentavos += charge;
    billableChargeCentavos += Number(b.billableChargeCentavos);
    nonBillableChargeCentavos += Number(b.nonBillableChargeCentavos);

    const candidate = activeMetric === 'minutes' ? dur : activeMetric === 'charge' ? charge : calls;
    if (candidate > 0 && candidate > peakHourValue) {
      peakHourValue = candidate;
      peakHourCalls = calls;
      peakHour = hour;
    }
  }

  const busiest =
    activeExtension !== null ? extensions.find((e) => e.extension === activeExtension) ?? null : extensions[0] ?? null;
  const busiestValue = !busiest
    ? 0
    : activeMetric === 'minutes'
      ? busiest.totalDurationSec
      : activeMetric === 'charge'
        ? busiest.subscriberChargeCentavos
        : busiest.totalCalls;

  res.json({
    period: periodRow,
    filters: { departmentId: activeDeptId, extension: activeExtension, metric: activeMetric },
    summary: {
      totalCalls,
      billableCalls,
      answeredCalls,
      unansweredCalls,
      totalDurationSec,
      billableDurationSec,
      nonBillableDurationSec,
      baseCostCentavos,
      subscriberChargeCentavos,
      billableChargeCentavos,
      nonBillableChargeCentavos,
      activeExtensions: extensions.length,
      peakHour,
      peakHourCalls,
      peakHourValue: peakHour === null ? 0 : peakHourValue,
      busiestExtension: busiest?.extension ?? null,
      busiestExtensionCalls: busiest?.totalCalls ?? 0,
      busiestExtensionValue: busiestValue,
    },
    topSeries,
    hourly,
    extensions,
  });
});

// Carrier Invoice Import & Variance Reconciliation
apiRouter.post(
  '/accounting/reconciliation/preview-csv',
  requireAuth,
  requireRole('Billing Administrator', 'System Administrator'),
  upload.single('file'),
  (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'CSV file is required.' });
      return;
    }
    const resolvedUpload = resolveUploadedImportFile(file.path);
    if (!resolvedUpload) {
      res.status(400).json({ error: 'Invalid upload path' });
      return;
    }
    try {
      const rawCsv = fs.readFileSync(resolvedUpload, 'utf8');
      const { headers, rows } = parseCsvTable(rawCsv);
      const suggestedMap = detectColumnMapping(headers);
      const safeName = path.basename(file.originalname || 'invoice.csv').replace(/[\r\n"]/g, '').slice(0, 120) || 'invoice.csv';
      res.json({
        fileName: safeName,
        headers,
        suggestedMap,
        totalRows: rows.length,
        previewRows: rows.slice(0, 5),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to parse CSV file.' });
    } finally {
      try {
        fs.unlinkSync(resolvedUpload);
      } catch {
        // ignore cleanup errors
      }
    }
  }
);

apiRouter.post(
  '/accounting/reconciliation/import',
  requireAuth,
  requireRole('Billing Administrator', 'System Administrator'),
  upload.single('file'),
  (req, res) => {
    const file = req.file;
    if (!file) {
      res.status(400).json({ error: 'CSV file is required.' });
      return;
    }
    const resolvedUpload = resolveUploadedImportFile(file.path);
    if (!resolvedUpload) {
      res.status(400).json({ error: 'Invalid upload path' });
      return;
    }
    try {
      const columnMapSchema = z.object({
        date: z.string().trim().min(1, 'Map the invoice Date column.'),
        number: z.string().trim().min(1, 'Map the invoice Dialed Number column.'),
        duration: z.string().trim().min(1, 'Map the invoice Duration column.'),
        amount: z.string().trim().min(1, 'Map the invoice Amount column.'),
      });
      const bodySchema = z.object({
        name: z.string().trim().min(1, 'Batch name is required.').max(120, 'Batch name must be 120 characters or fewer.'),
        carrierName: z.string().trim().max(100).optional().default(''),
        billingPeriodId: z.preprocess(
          (v) => (v === '' || v === null || v === undefined ? null : Number(v)),
          z.number().int().positive().nullable()
        ),
        durationToleranceSec: z.preprocess(
          (v) => (v === '' || v === null || v === undefined ? 5 : Number(v)),
          z.number().int().min(0).max(3600)
        ),
        amountToleranceCentavos: z.preprocess(
          (v) => (v === '' || v === null || v === undefined ? 50 : Number(v)),
          z.number().int().min(0).max(1_000_000)
        ),
        dateToleranceDays: z.preprocess(
          (v) => (v === '' || v === null || v === undefined ? 0 : Number(v)),
          z.number().int().min(0).max(7)
        ),
        columnMap: z.preprocess((v) => {
          if (typeof v === 'string') {
            try {
              return JSON.parse(v);
            } catch {
              return null;
            }
          }
          return v;
        }, columnMapSchema),
      });

      const parsed = bodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid reconciliation import parameters.', issues: parsed.error.issues });
        return;
      }

      if (parsed.data.billingPeriodId !== null) {
        const periodExists = db
          .prepare('SELECT id FROM billing_periods WHERE id = ?')
          .get(parsed.data.billingPeriodId);
        if (!periodExists) {
          res.status(404).json({ error: 'Selected billing period was not found.' });
          return;
        }
      }

      const rawCsv = fs.readFileSync(resolvedUpload, 'utf8');
      const safeName = path.basename(file.originalname || 'invoice.csv').replace(/[\r\n"]/g, '').slice(0, 120) || 'invoice.csv';
      const result = runCarrierReconciliation({
        name: parsed.data.name,
        carrierName: parsed.data.carrierName,
        billingPeriodId: parsed.data.billingPeriodId,
        fileName: safeName,
        rawCsv,
        columnMap: parsed.data.columnMap,
        durationToleranceSec: parsed.data.durationToleranceSec,
        amountToleranceCentavos: parsed.data.amountToleranceCentavos,
        dateToleranceDays: parsed.data.dateToleranceDays,
        createdBy: req.user!.username,
      });

      logAudit(
        req.user!.username,
        'IMPORT_RECONCILIATION',
        'carrier_reconciliation_batches',
        String(result.batch.id),
        `Imported carrier invoice "${result.batch.name}" (${result.batch.total_invoice_lines} lines: ${result.batch.matched_count} matched, ${result.batch.variance_count} variance, ${result.batch.unmatched_invoice_count} invoice-only, ${result.batch.unmatched_smdr_count} SMDR-only, ${result.skippedRows} skipped).`
      );

      res.status(201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Reconciliation import failed.' });
    } finally {
      try {
        fs.unlinkSync(resolvedUpload);
      } catch {
        // ignore cleanup errors
      }
    }
  }
);

apiRouter.get(
  '/accounting/reconciliation',
  requireAuth,
  requireRole('Billing Administrator', 'System Administrator', 'Auditor'),
  (_req, res) => {
    res.json({ batches: listReconciliationBatches() });
  }
);

apiRouter.get(
  '/accounting/reconciliation/:id',
  requireAuth,
  requireRole('Billing Administrator', 'System Administrator', 'Auditor'),
  (req, res) => {
    const batchId = parsePositiveInt(req.params.id);
    if (!batchId) {
      res.status(400).json({ error: 'Invalid reconciliation batch id.' });
      return;
    }
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    const limit = parsePositiveInt(req.query.limit) ?? 200;
    const offset = parseNonNegativeInt(req.query.offset) ?? 0;

    const detail = getReconciliationBatchDetail(batchId, { status, search, limit, offset });
    if (!detail) {
      res.status(404).json({ error: 'Reconciliation batch not found.' });
      return;
    }
    res.json(detail);
  }
);

apiRouter.get(
  '/accounting/reconciliation/:id/export',
  requireAuth,
  requireRole('Billing Administrator', 'System Administrator', 'Auditor'),
  (req, res) => {
    const batchId = parsePositiveInt(req.params.id);
    if (!batchId) {
      res.status(400).json({ error: 'Invalid reconciliation batch id.' });
      return;
    }
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const exported = exportReconciliationCsv(batchId, status);
    if (!exported) {
      res.status(404).json({ error: 'Reconciliation batch not found.' });
      return;
    }
    const safeFileName = exported.fileName.replace(/[\r\n"]/g, '');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
    res.send(exported.csv);
  }
);

apiRouter.delete(
  '/accounting/reconciliation/:id',
  requireAuth,
  requireRole('Billing Administrator', 'System Administrator'),
  (req, res) => {
    const batchId = parsePositiveInt(req.params.id);
    if (!batchId) {
      res.status(400).json({ error: 'Invalid reconciliation batch id.' });
      return;
    }
    const existing = db
      .prepare('SELECT id, name FROM carrier_reconciliation_batches WHERE id = ?')
      .get(batchId) as { id: number; name: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Reconciliation batch not found.' });
      return;
    }
    db.prepare('DELETE FROM carrier_reconciliation_batches WHERE id = ?').run(batchId);
    logAudit(
      req.user!.username,
      'DELETE_RECONCILIATION',
      'carrier_reconciliation_batches',
      String(batchId),
      `Deleted carrier reconciliation batch "${existing.name}".`
    );
    res.json({ ok: true });
  }
);

// Lightweight sites listing for global header filter
apiRouter.get('/sites', requireAuth, (_req, res) => {
  const sites = db.prepare('SELECT id, name, site_code, home_area_code, timezone FROM sites ORDER BY id ASC').all();
  res.json({ sites });
});

// Enterprise & Organization Management
apiRouter.get('/organization', requireAuth, (_req, res) => {
  const enterprise = db.prepare('SELECT * FROM enterprises LIMIT 1').get();
  const sites = db.prepare('SELECT * FROM sites').all();
  const departments = db
    .prepare(
      `SELECT d.*, s.name as site_name,
              (SELECT cc.code FROM cost_centers cc WHERE cc.department_id = d.id LIMIT 1) as cost_center_code
       FROM departments d
       LEFT JOIN sites s ON s.id = d.site_id`
    )
    .all();
  const costCenters = db
    .prepare(
      `SELECT cc.*, d.name as department_name
       FROM cost_centers cc
       LEFT JOIN departments d ON d.id = cc.department_id
       ORDER BY cc.code ASC`
    )
    .all();
  const rawEmployees = db
    .prepare(
      `SELECT e.*, d.name as department_name, cc.code as cost_center_code, s.name as site_name
       FROM employees e
       LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN cost_centers cc ON cc.id = e.cost_center_id
       LEFT JOIN sites s ON s.id = e.site_id
       ORDER BY e.full_name ASC, e.id ASC`
    )
    .all() as Array<Record<string, unknown>>;

  const rawExtensions = db
    .prepare(
      `SELECT ext.*, p.name as pbx_name, s.name as site_name
       FROM extensions ext
       JOIN pbx_systems p ON p.id = ext.pbx_id
       JOIN sites s ON s.id = p.site_id
       ORDER BY p.id, ext.extension_number`
    )
    .all() as Array<{
    id: number;
    pbx_id: number;
    extension_number: string;
    pbx_name: string;
    site_name: string;
    [key: string]: unknown;
  }>;

  const allAssignmentHistory = db
    .prepare(
      `SELECT ea.id, ea.extension_id, ea.employee_id, emp.full_name as employee_name, emp.employee_code,
              ea.effective_from, ea.effective_to
       FROM extension_assignments ea
       JOIN employees emp ON emp.id = ea.employee_id
       ORDER BY ea.effective_from DESC, ea.id DESC`
    )
    .all() as Array<{
    id: number;
    extension_id: number;
    employee_id: number;
    employee_name: string;
    employee_code: string;
    effective_from: string;
    effective_to: string | null;
  }>;

  const historyByExtId = new Map<number, typeof allAssignmentHistory>();
  for (const h of allAssignmentHistory) {
    const list = historyByExtId.get(h.extension_id) ?? [];
    list.push(h);
    historyByExtId.set(h.extension_id, list);
  }

  const pbxTodayCache = new Map<number, string>();
  const getTodayForPbx = (pbxId: number): string => {
    let d = pbxTodayCache.get(pbxId);
    if (!d) {
      d = getPbxTodayIso(pbxId);
      pbxTodayCache.set(pbxId, d);
    }
    return d;
  };

  const assignedExtByEmpId = new Map<
    number,
    Array<{ extensionId: number; pbxId: number; pbxName: string; extensionNumber: string; effectiveFrom: string | null }>
  >();

  const extensions = rawExtensions.map((ext) => {
    const pbxToday = getTodayForPbx(ext.pbx_id);
    const history = historyByExtId.get(ext.id) ?? [];
    const active = history.find(
      (h) =>
        h.effective_from <= pbxToday &&
        (!h.effective_to || (h.effective_to >= h.effective_from && h.effective_to >= pbxToday))
    );
    const scheduled = history
      .filter((h) => h.effective_from > pbxToday && (!h.effective_to || h.effective_to >= h.effective_from))
      .sort((a, b) => a.effective_from.localeCompare(b.effective_from) || b.id - a.id)[0];
    const past = history.filter((h) => h.id !== active?.id && h.effective_from <= pbxToday);

    if (active) {
      const list = assignedExtByEmpId.get(active.employee_id) ?? [];
      list.push({
        extensionId: ext.id,
        pbxId: ext.pbx_id,
        pbxName: ext.pbx_name,
        extensionNumber: ext.extension_number,
        effectiveFrom: active.effective_from,
      });
      assignedExtByEmpId.set(active.employee_id, list);
    }

    return {
      ...ext,
      assigned_employee: active?.employee_name ?? null,
      assigned_employee_id: active?.employee_id ?? null,
      effective_from: active?.effective_from ?? null,
      scheduled_employee: scheduled?.employee_name ?? null,
      scheduled_employee_id: scheduled?.employee_id ?? null,
      scheduled_effective_from: scheduled?.effective_from ?? null,
      history_count: past.length,
      previous_employee: past[0]?.employee_name ?? null,
      previous_effective_to: past[0]?.effective_to ?? null,
      assignment_history: history,
    };
  });

  const employees = rawEmployees.map((e) => {
    const empId = Number(e.id);
    const exts = assignedExtByEmpId.get(empId) ?? [];
    return {
      ...e,
      assigned_extensions: exts,
      primary_extension_id: exts[0]?.extensionId ?? null,
      primary_pbx_id: exts[0]?.pbxId ?? null,
      primary_extension_number: exts[0]?.extensionNumber ?? null,
    };
  });
  const trunkGroups = db
    .prepare(
      `SELECT tg.*, p.name as pbx_name, tp.name as tariff_plan_name,
              COUNT(t.id) as trunk_count
       FROM trunk_groups tg
       JOIN pbx_systems p ON p.id = tg.pbx_id
       LEFT JOIN tariff_plans tp ON tp.id = tg.tariff_plan_id
       LEFT JOIN trunks t ON t.trunk_group_id = tg.id
       GROUP BY tg.id
       ORDER BY tg.pbx_id ASC, tg.group_code ASC`
    )
    .all();
  const trunks = db
    .prepare(
      `SELECT t.*, p.name as pbx_name,
              tg.group_code as trunk_group_code, tg.name as trunk_group_name, tg.trunk_type
       FROM trunks t
       JOIN pbx_systems p ON p.id = t.pbx_id
       LEFT JOIN trunk_groups tg ON tg.id = t.trunk_group_id
       ORDER BY t.pbx_id ASC, t.trunk_identifier ASC`
    )
    .all();
  const unmappedTrunks = db
    .prepare(
      `SELECT src.pbx_id, p.name as pbx_name, src.trunk_identifier,
              COUNT(DISTINCT src.call_ref) as call_count, MAX(src.started_at) as last_seen_at
       FROM (
         SELECT lc.pbx_id, UPPER(TRIM(lc.trunk_identifier)) as trunk_identifier, lc.id as call_ref, lc.started_at
         FROM logical_calls lc
         WHERE lc.trunk_identifier IS NOT NULL AND TRIM(lc.trunk_identifier) != ''
         UNION ALL
         SELECT cl.pbx_id, UPPER(TRIM(cl.trunk_number)) as trunk_identifier, COALESCE(cl.logical_call_id, -cl.raw_record_id) as call_ref, cl.started_at
         FROM call_legs cl
         WHERE cl.trunk_number IS NOT NULL AND TRIM(cl.trunk_number) != ''
       ) src
       JOIN pbx_systems p ON p.id = src.pbx_id
       WHERE NOT EXISTS (
         SELECT 1 FROM trunks t
         WHERE t.pbx_id = src.pbx_id AND UPPER(TRIM(t.trunk_identifier)) = src.trunk_identifier
       )
       GROUP BY src.pbx_id, src.trunk_identifier
       ORDER BY call_count DESC
       LIMIT 30`
    )
    .all();
  const areaCodes = db.prepare('SELECT * FROM area_codes ORDER BY area_code').all();
  const accountCodes = db
    .prepare(
      `SELECT ac.*, cc.code as cost_center_code, cc.name as cost_center_name
       FROM account_codes ac
       LEFT JOIN cost_centers cc ON cc.id = ac.cost_center_id
       ORDER BY ac.code ASC`
    )
    .all();
  const unmappedAccountCodes = db
    .prepare(
      `SELECT src.code, COUNT(DISTINCT src.call_ref) as call_count, MAX(src.started_at) as last_seen_at
       FROM (
         SELECT TRIM(lc.account_code) as code, lc.id as call_ref, lc.started_at
         FROM logical_calls lc
         WHERE lc.account_code IS NOT NULL AND TRIM(lc.account_code) != ''
         UNION ALL
         SELECT TRIM(cl.account_code) as code, COALESCE(cl.logical_call_id, -cl.raw_record_id) as call_ref, cl.started_at
         FROM call_legs cl
         WHERE cl.account_code IS NOT NULL AND TRIM(cl.account_code) != ''
       ) src
       WHERE NOT EXISTS (
         SELECT 1 FROM account_codes ac
         WHERE LOWER(TRIM(ac.code)) = LOWER(src.code)
       )
       GROUP BY LOWER(src.code)
       ORDER BY call_count DESC
       LIMIT 30`
    )
    .all();

  res.json({
    enterprise,
    sites,
    departments,
    costCenters,
    employees,
    extensions,
    trunkGroups,
    trunks,
    unmappedTrunks,
    areaCodes,
    accountCodes,
    unmappedAccountCodes,
  });
});

apiRouter.put('/organization/enterprise', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2, 'Enterprise name must be at least 2 characters.').max(120, 'Enterprise name must be 120 characters or fewer.'),
    currency: z.string().trim().min(3, 'Currency code must be between 3 and 6 characters.').max(6, 'Currency code must be between 3 and 6 characters.').optional(),
    timezone: z.string().trim().min(2, 'Timezone must be at least 2 characters.').max(60, 'Timezone must be 60 characters or fewer.').optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid enterprise profile details', issues: parsed.error.issues });
    return;
  }
  const existing = db.prepare('SELECT id, currency, timezone FROM enterprises ORDER BY id LIMIT 1').get() as
    | { id: number; currency: string; timezone: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Enterprise record not found' });
    return;
  }
  const d = parsed.data;
  const nextCurrency = (d.currency ?? existing.currency).toUpperCase();
  const nextTimezone = d.timezone ?? existing.timezone;
  if (!isValidIanaTimeZone(nextTimezone)) {
    res.status(400).json({ error: 'Invalid IANA timezone identifier (e.g. Asia/Manila)' });
    return;
  }
  db.prepare('UPDATE enterprises SET name = ?, currency = ?, timezone = ?, commissioned = 1 WHERE id = ?').run(
    d.name,
    nextCurrency,
    nextTimezone,
    existing.id
  );
  logAudit(req.user!.username, 'UPDATE_ENTERPRISE', 'enterprises', existing.id, `Updated company profile to ${d.name} (${nextCurrency}, ${nextTimezone})`);
  res.json({ enterprise: { id: existing.id, name: d.name, currency: nextCurrency, timezone: nextTimezone } });
});

apiRouter.post('/organization/sites', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2, 'Site name must be at least 2 characters.').max(80, 'Site name must be 80 characters or fewer.'),
    siteCode: z.string().trim().min(2, 'Site code must be at least 2 characters.').max(20, 'Site code must be 20 characters or fewer.'),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/, 'Home area code must start with 0 followed by 1 to 3 digits (e.g., 02 or 032).').default('02'),
    timezone: z.string().trim().min(2, 'Timezone must be a valid IANA identifier.').max(60, 'Timezone must be 60 characters or fewer.').default('Asia/Manila'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid site payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!isValidIanaTimeZone(d.timezone)) {
    res.status(400).json({ error: 'Invalid IANA timezone identifier (e.g. Asia/Manila)' });
    return;
  }
  const cleanCode = d.siteCode.toUpperCase();
  const duplicate = db.prepare('SELECT id FROM sites WHERE site_code = ?').get(cleanCode);
  if (duplicate) {
    res.status(409).json({ error: `Site code ${cleanCode} already exists.` });
    return;
  }
  const ent = db.prepare('SELECT id FROM enterprises LIMIT 1').get() as { id: number } | undefined;
  if (!ent) {
    res.status(400).json({ error: 'Enterprise record not initialized.' });
    return;
  }
  const info = db
    .prepare('INSERT INTO sites (enterprise_id, name, site_code, home_area_code, timezone) VALUES (?, ?, ?, ?, ?)')
    .run(ent.id, d.name, cleanCode, d.homeAreaCode, d.timezone);
  const siteId = Number(info.lastInsertRowid);
  logAudit(req.user!.username, 'CREATE_SITE', 'sites', siteId, `Added site ${d.name} (${cleanCode}, area ${d.homeAreaCode})`);
  res.status(201).json({ id: siteId });
});

apiRouter.put('/organization/sites/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid site ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, name, site_code, home_area_code, timezone FROM sites WHERE id = ?').get(id) as
    | { id: number; name: string; site_code: string; home_area_code: string; timezone: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Site not found.' });
    return;
  }

  const schema = z.object({
    name: z.string().trim().min(2, 'Site name must be at least 2 characters.').max(80, 'Site name must be 80 characters or fewer.'),
    siteCode: z.string().trim().min(2, 'Site code must be at least 2 characters.').max(20, 'Site code must be 20 characters or fewer.'),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/, 'Home area code must start with 0 followed by 1 to 3 digits (e.g., 02 or 032).'),
    timezone: z.string().trim().min(2, 'Timezone must be a valid IANA identifier.').max(60, 'Timezone must be 60 characters or fewer.').default('Asia/Manila'),
    syncControllers: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid site update details', issues: parsed.error.issues });
    return;
  }

  const d = parsed.data;
  if (!isValidIanaTimeZone(d.timezone)) {
    res.status(400).json({ error: 'Invalid IANA timezone identifier (e.g. Asia/Manila)' });
    return;
  }
  const cleanCode = d.siteCode.toUpperCase();
  const duplicate = db.prepare('SELECT id FROM sites WHERE site_code = ? AND id != ?').get(cleanCode, id);
  if (duplicate) {
    res.status(409).json({ error: `Site code ${cleanCode} is already assigned to another site.` });
    return;
  }

  let syncedControllers = 0;
  db.transaction(() => {
    db.prepare('UPDATE sites SET name = ?, site_code = ?, home_area_code = ?, timezone = ? WHERE id = ?').run(
      d.name,
      cleanCode,
      d.homeAreaCode,
      d.timezone,
      id
    );
    if (d.syncControllers) {
      const info = db.prepare('UPDATE pbx_systems SET home_area_code = ? WHERE site_id = ?').run(d.homeAreaCode, id);
      syncedControllers = info.changes;
    }
  })();

  logAudit(
    req.user!.username,
    'UPDATE_SITE',
    'sites',
    id,
    `Updated site ${d.name} (${cleanCode}, Area=${d.homeAreaCode}${d.syncControllers ? `, synced ${syncedControllers} MiVB controller(s)` : ''})`
  );
  res.json({ ok: true, syncedControllers });
});

apiRouter.delete('/organization/sites/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid site ID.' });
    return;
  }
  const totalSites = (db.prepare('SELECT COUNT(*) as c FROM sites').get() as { c: number }).c;
  if (totalSites <= 1) {
    res.status(409).json({ error: 'Cannot delete the last remaining enterprise site.' });
    return;
  }
  if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'Site not found.' });
    return;
  }
  const hasPbx = (db.prepare('SELECT COUNT(*) as c FROM pbx_systems WHERE site_id = ?').get(id) as { c: number }).c;
  const hasCalls = (db.prepare('SELECT COUNT(*) as c FROM logical_calls WHERE site_id = ?').get(id) as { c: number }).c;
  const lockedSiteRef = hasLockedReferencesForEntity('site_id', id);
  if (hasPbx > 0 || hasCalls > 0 || lockedSiteRef.locked) {
    res.status(409).json({
      error: lockedSiteRef.locked
        ? `Cannot delete site because ${lockedSiteRef.count} locked-period record(s) reference this site.`
        : 'Remove or reassign PBX controllers and call history on this site before deleting it.',
    });
    return;
  }
  db.transaction(() => {
    db.prepare('UPDATE users SET department_id = NULL WHERE department_id IN (SELECT id FROM departments WHERE site_id = ?)').run(id);
    db.prepare(
      'UPDATE account_codes SET cost_center_id = NULL WHERE cost_center_id IN (SELECT id FROM cost_centers WHERE department_id IN (SELECT id FROM departments WHERE site_id = ?))'
    ).run(id);
    db.prepare(
      `UPDATE logical_calls
       SET employee_id = CASE WHEN employee_id IN (SELECT id FROM employees WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?)) THEN NULL ELSE employee_id END,
           department_id = CASE WHEN department_id IN (SELECT id FROM departments WHERE site_id = ?) THEN NULL ELSE department_id END,
           cost_center_id = CASE WHEN cost_center_id IN (SELECT id FROM cost_centers WHERE department_id IN (SELECT id FROM departments WHERE site_id = ?)) THEN NULL ELSE cost_center_id END
       WHERE (employee_id IN (SELECT id FROM employees WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?))
          OR department_id IN (SELECT id FROM departments WHERE site_id = ?)
          OR cost_center_id IN (SELECT id FROM cost_centers WHERE department_id IN (SELECT id FROM departments WHERE site_id = ?)))
         AND id IN (
           SELECT lc.id FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         )`
    ).run(id, id, id, id, id, id, id, id);
    db.prepare(
      `DELETE FROM billing_adjustments
       WHERE (department_id IN (SELECT id FROM departments WHERE site_id = ?)
          OR employee_id IN (SELECT id FROM employees WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?)))
         AND billing_period_id IN (SELECT id FROM billing_periods WHERE status != 'locked')`
    ).run(id, id, id);
    db.prepare(
      'DELETE FROM extension_assignments WHERE employee_id IN (SELECT id FROM employees WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?))'
    ).run(id, id);
    db.prepare('DELETE FROM employees WHERE site_id = ? OR department_id IN (SELECT id FROM departments WHERE site_id = ?)').run(id, id);
    db.prepare('DELETE FROM cost_centers WHERE department_id IN (SELECT id FROM departments WHERE site_id = ?)').run(id);
    db.prepare('DELETE FROM departments WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM sites WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_SITE', 'sites', id, `Deleted site #${id}`);
  res.json({ deleted: true });
});

apiRouter.put('/organization/trunk-groups/:id/tariff-plan', requireAuth, requireRole('Billing Administrator', 'System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid trunk group ID' });
    return;
  }
  const schema = z.object({ tariffPlanId: z.number().int().positive('Please select a valid tariff plan.').nullable() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff plan selection' });
    return;
  }
  const trunkGroup = db.prepare('SELECT id, trunk_type FROM trunk_groups WHERE id = ?').get(id) as
    | { id: number; trunk_type: string }
    | undefined;
  if (!trunkGroup) {
    res.status(404).json({ error: 'Trunk group not found' });
    return;
  }
  if (trunkGroup.trunk_type === 'private' && parsed.data.tariffPlanId !== null) {
    res.status(409).json({
      error: 'Private tie-trunks are excluded from carrier billing and cannot be assigned a tariff plan.',
    });
    return;
  }
  if (parsed.data.tariffPlanId !== null && !db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(parsed.data.tariffPlanId)) {
    res.status(404).json({ error: 'Selected tariff plan not found' });
    return;
  }
  db.prepare('UPDATE trunk_groups SET tariff_plan_id = ? WHERE id = ?').run(parsed.data.tariffPlanId, id);
  logAudit(req.user!.username, 'UPDATE_TRUNK_GROUP_PLAN', 'trunk_groups', id, `Assigned tariff plan #${parsed.data.tariffPlanId}`);
  res.json({ ok: true });
});

const trunkGroupMutationSchema = z.object({
  pbxId: z.number().int().positive('Please select a valid PBX controller.'),
  groupCode: z.string().trim().min(1, 'Trunk group code is required.').max(20, 'Trunk group code must be 20 characters or fewer.'),
  name: z.string().trim().min(2, 'Trunk group name must be at least 2 characters.').max(100, 'Trunk group name must be 100 characters or fewer.'),
  trunkType: z.enum(['public', 'private']).default('public'),
  tariffPlanId: z.number().int().positive('Please select a valid tariff plan.').nullable().optional(),
  sipHost: z.string().trim().max(120, 'SIP host must be 120 characters or fewer.').optional().default(''),
  pilotDid: z.string().trim().max(40, 'Pilot DID must be 40 characters or fewer.').optional().default(''),
  channelCount: z.number().int().min(0, 'Channel count cannot be negative.').max(5000, 'Channel count cannot exceed 5,000.').optional().default(30),
  transport: z.enum(['UDP', 'TCP', 'TLS', 'PRI']).optional().default('UDP'),
  notes: z.string().trim().max(240, 'Notes must be 240 characters or fewer.').optional().default(''),
});

apiRouter.post('/organization/trunk-groups', requireAuth, requireRole('System Administrator'), (req, res) => {
  const parsed = trunkGroupMutationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid trunk group configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.groupCode.toUpperCase();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }
  const effectivePlanId = d.trunkType === 'private' ? null : (d.tariffPlanId ?? null);
  if (effectivePlanId !== null && !db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(effectivePlanId)) {
    res.status(404).json({ error: 'Selected tariff plan not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM trunk_groups WHERE pbx_id = ? AND UPPER(group_code) = ?').get(d.pbxId, cleanCode)) {
    res.status(409).json({ error: `Trunk group code "${cleanCode}" already exists on this controller.` });
    return;
  }

  const info = db
    .prepare(
      `INSERT INTO trunk_groups (
         pbx_id, group_code, name, trunk_type, tariff_plan_id,
         sip_host, pilot_did, channel_count, transport, notes
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      d.pbxId,
      cleanCode,
      d.name,
      d.trunkType,
      effectivePlanId,
      d.sipHost,
      d.pilotDid,
      d.channelCount,
      d.transport,
      d.notes
    );
  const newId = Number(info.lastInsertRowid);
  logAudit(
    req.user!.username,
    'CREATE_TRUNK_GROUP',
    'trunk_groups',
    newId,
    `Created ${d.trunkType} trunk group ${cleanCode} (${d.name}, ${d.transport}${d.sipHost ? ` @ ${d.sipHost}` : ''})`
  );
  res.status(201).json({ id: newId });
});

apiRouter.put('/organization/trunk-groups/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid trunk group ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, pbx_id, group_code FROM trunk_groups WHERE id = ?').get(id) as
    | { id: number; pbx_id: number; group_code: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Trunk group not found.' });
    return;
  }
  const parsed = trunkGroupMutationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid trunk group configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.groupCode.toUpperCase();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }
  if (d.pbxId !== existing.pbx_id) {
    const linkedTrunks = (db.prepare('SELECT COUNT(*) as c FROM trunks WHERE trunk_group_id = ?').get(id) as { c: number }).c;
    if (linkedTrunks > 0) {
      res.status(409).json({
        error: 'Reassign or remove mapped trunks in this trunk group before moving it to another controller.',
      });
      return;
    }
  }
  const effectivePlanId = d.trunkType === 'private' ? null : (d.tariffPlanId ?? null);
  if (effectivePlanId !== null && !db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(effectivePlanId)) {
    res.status(404).json({ error: 'Selected tariff plan not found.' });
    return;
  }
  if (
    db
      .prepare('SELECT id FROM trunk_groups WHERE pbx_id = ? AND UPPER(group_code) = ? AND id != ?')
      .get(d.pbxId, cleanCode, id)
  ) {
    res.status(409).json({ error: `Trunk group code "${cleanCode}" is already assigned on this controller.` });
    return;
  }

  db.prepare(
    `UPDATE trunk_groups
     SET pbx_id = ?, group_code = ?, name = ?, trunk_type = ?, tariff_plan_id = ?,
         sip_host = ?, pilot_did = ?, channel_count = ?, transport = ?, notes = ?
     WHERE id = ?`
  ).run(
    d.pbxId,
    cleanCode,
    d.name,
    d.trunkType,
    effectivePlanId,
    d.sipHost,
    d.pilotDid,
    d.channelCount,
    d.transport,
    d.notes,
    id
  );
  logAudit(
    req.user!.username,
    'UPDATE_TRUNK_GROUP',
    'trunk_groups',
    id,
    `Updated trunk group ${cleanCode} (${d.name}, ${d.trunkType}, ${d.transport}${d.sipHost ? ` @ ${d.sipHost}` : ''})`
  );
  res.json({ ok: true });
});

apiRouter.delete('/organization/trunk-groups/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid trunk group ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, group_code, name FROM trunk_groups WHERE id = ?').get(id) as
    | { id: number; group_code: string; name: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Trunk group not found.' });
    return;
  }
  const lockedTgRef = hasLockedReferencesForEntity('trunk_group_id', id);
  if (lockedTgRef.locked) {
    res.status(409).json({
      error: `Cannot delete trunk group "${existing.group_code}" because ${lockedTgRef.count} call record(s) belong to a locked billing period${lockedTgRef.periodCode ? ` (${lockedTgRef.periodCode})` : ''}.`,
    });
    return;
  }
  db.transaction(() => {
    db.prepare(
      `UPDATE logical_calls
       SET trunk_group_id = NULL
       WHERE trunk_group_id = ?
         AND id IN (
           SELECT lc.id FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         )`
    ).run(id);
    db.prepare('UPDATE trunks SET trunk_group_id = NULL WHERE trunk_group_id = ?').run(id);
    db.prepare('DELETE FROM trunk_groups WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_TRUNK_GROUP', 'trunk_groups', id, `Deleted trunk group ${existing.group_code} (${existing.name})`);
  res.json({ deleted: true });
});

const trunkMutationSchema = z.object({
  pbxId: z.number().int().positive('Please select a valid PBX controller.'),
  trunkGroupId: z.number().int().positive('Please select a valid trunk group.').nullable(),
  trunkIdentifier: z.string().trim().min(1, 'Trunk identifier is required.').max(20, 'Trunk identifier must be 20 characters or fewer.'),
  description: z.string().trim().max(120, 'Trunk description must be 120 characters or fewer.').optional().default(''),
});

apiRouter.post('/organization/trunks', requireAuth, requireRole('System Administrator'), (req, res) => {
  const parsed = trunkMutationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid trunk channel mapping payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanTrunkId = d.trunkIdentifier.toUpperCase();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }
  if (d.trunkGroupId !== null) {
    const tg = db.prepare('SELECT id, pbx_id FROM trunk_groups WHERE id = ?').get(d.trunkGroupId) as
      | { id: number; pbx_id: number }
      | undefined;
    if (!tg) {
      res.status(404).json({ error: 'Selected trunk group not found.' });
      return;
    }
    if (tg.pbx_id !== d.pbxId) {
      res.status(400).json({ error: 'Selected trunk group belongs to a different PBX controller.' });
      return;
    }
  }
  if (db.prepare('SELECT id FROM trunks WHERE pbx_id = ? AND UPPER(TRIM(trunk_identifier)) = ?').get(d.pbxId, cleanTrunkId)) {
    res.status(409).json({ error: `Trunk identifier "${cleanTrunkId}" is already configured on this controller.` });
    return;
  }

  let newId = 0;
  let syncedCalls = 0;
  db.transaction(() => {
    const info = db
      .prepare('INSERT INTO trunks (pbx_id, trunk_group_id, trunk_identifier, description) VALUES (?, ?, ?, ?)')
      .run(d.pbxId, d.trunkGroupId, cleanTrunkId, d.description);
    newId = Number(info.lastInsertRowid);
    const syncInfo = db
      .prepare(
        `UPDATE logical_calls
         SET trunk_group_id = ?
         WHERE pbx_id = ?
           AND UPPER(TRIM(COALESCE(trunk_identifier, ''))) = ?
           AND id IN (
             SELECT lc.id FROM logical_calls lc
             LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
             WHERE ${OPEN_PERIOD_CALL_PREDICATE}
           )`
      )
      .run(d.trunkGroupId, d.pbxId, cleanTrunkId);
    syncedCalls = syncInfo.changes;
  })();

  logAudit(
    req.user!.username,
    'CREATE_TRUNK',
    'trunks',
    newId,
    `Mapped SMDR trunk "${cleanTrunkId}" to trunk group #${d.trunkGroupId ?? 'Unassigned'} (synced ${syncedCalls} open calls)`
  );
  res.status(201).json({ id: newId, syncedCalls });
});

apiRouter.put('/organization/trunks/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid trunk ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, pbx_id, trunk_identifier FROM trunks WHERE id = ?').get(id) as
    | { id: number; pbx_id: number; trunk_identifier: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Trunk configuration not found.' });
    return;
  }
  const parsed = trunkMutationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid trunk channel mapping payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanTrunkId = d.trunkIdentifier.toUpperCase();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }
  if (d.trunkGroupId !== null) {
    const tg = db.prepare('SELECT id, pbx_id FROM trunk_groups WHERE id = ?').get(d.trunkGroupId) as
      | { id: number; pbx_id: number }
      | undefined;
    if (!tg) {
      res.status(404).json({ error: 'Selected trunk group not found.' });
      return;
    }
    if (tg.pbx_id !== d.pbxId) {
      res.status(400).json({ error: 'Selected trunk group belongs to a different PBX controller.' });
      return;
    }
  }
  if (
    db
      .prepare('SELECT id FROM trunks WHERE pbx_id = ? AND UPPER(TRIM(trunk_identifier)) = ? AND id != ?')
      .get(d.pbxId, cleanTrunkId, id)
  ) {
    res.status(409).json({ error: `Trunk identifier "${cleanTrunkId}" is already configured on this controller.` });
    return;
  }

  let syncedCalls = 0;
  db.transaction(() => {
    db.prepare('UPDATE trunks SET pbx_id = ?, trunk_group_id = ?, trunk_identifier = ?, description = ? WHERE id = ?').run(
      d.pbxId,
      d.trunkGroupId,
      cleanTrunkId,
      d.description,
      id
    );
    if (existing.pbx_id !== d.pbxId || existing.trunk_identifier.trim().toUpperCase() !== cleanTrunkId) {
      db.prepare(
        `UPDATE logical_calls
         SET trunk_group_id = NULL
         WHERE pbx_id = ?
           AND UPPER(TRIM(COALESCE(trunk_identifier, ''))) = ?
           AND id IN (
             SELECT lc.id FROM logical_calls lc
             LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
             WHERE ${OPEN_PERIOD_CALL_PREDICATE}
           )`
      ).run(existing.pbx_id, existing.trunk_identifier.trim().toUpperCase());
    }
    const syncInfo = db
      .prepare(
        `UPDATE logical_calls
         SET trunk_group_id = ?
         WHERE pbx_id = ?
           AND UPPER(TRIM(COALESCE(trunk_identifier, ''))) = ?
           AND id IN (
             SELECT lc.id FROM logical_calls lc
             LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
             WHERE ${OPEN_PERIOD_CALL_PREDICATE}
           )`
      )
      .run(d.trunkGroupId, d.pbxId, cleanTrunkId);
    syncedCalls = syncInfo.changes;
  })();

  logAudit(
    req.user!.username,
    'UPDATE_TRUNK',
    'trunks',
    id,
    `Updated SMDR trunk "${cleanTrunkId}" -> trunk group #${d.trunkGroupId ?? 'Unassigned'} (synced ${syncedCalls} open calls)`
  );
  res.json({ ok: true, syncedCalls });
});

apiRouter.delete('/organization/trunks/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid trunk ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, pbx_id, trunk_identifier FROM trunks WHERE id = ?').get(id) as
    | { id: number; pbx_id: number; trunk_identifier: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Trunk configuration not found.' });
    return;
  }
  db.transaction(() => {
    db.prepare(
      `UPDATE logical_calls
       SET trunk_group_id = NULL
       WHERE pbx_id = ?
         AND UPPER(TRIM(COALESCE(trunk_identifier, ''))) = ?
         AND id IN (
           SELECT lc.id FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         )`
    ).run(existing.pbx_id, existing.trunk_identifier.trim().toUpperCase());
    db.prepare('DELETE FROM trunks WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_TRUNK', 'trunks', id, `Removed SMDR trunk "${existing.trunk_identifier}"`);
  res.json({ deleted: true });
});

const accountCodeMutationSchema = z.object({
  code: z.string().trim().min(1, 'Account code is required.').max(30, 'Account code must be 30 characters or fewer.'),
  description: z.string().trim().min(2, 'Account code description must be at least 2 characters.').max(120, 'Account code description must be 120 characters or fewer.'),
  costCenterId: z.number().int().positive('Please select a valid cost center.').nullable().optional(),
  billable: z.boolean().default(true),
});

apiRouter.post('/organization/account-codes', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const parsed = accountCodeMutationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid account code configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.code.trim();
  const costCenterId = d.costCenterId ?? null;
  if (costCenterId !== null && !db.prepare('SELECT id FROM cost_centers WHERE id = ?').get(costCenterId)) {
    res.status(404).json({ error: 'Selected cost center not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM account_codes WHERE LOWER(code) = LOWER(?)').get(cleanCode)) {
    res.status(409).json({ error: `Account code "${cleanCode}" already exists.` });
    return;
  }
  let newId = 0;
  let syncedCalls = 0;
  db.transaction(() => {
    const info = db
      .prepare('INSERT INTO account_codes (code, description, cost_center_id, billable) VALUES (?, ?, ?, ?)')
      .run(cleanCode, d.description, costCenterId, d.billable ? 1 : 0);
    newId = Number(info.lastInsertRowid);
    if (costCenterId !== null) {
      const syncInfo = db
        .prepare(
          `UPDATE logical_calls
           SET cost_center_id = COALESCE(cost_center_id, ?)
           WHERE LOWER(TRIM(COALESCE(account_code, ''))) = LOWER(?)
             AND id IN (
               SELECT lc.id FROM logical_calls lc
               LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
               WHERE ${OPEN_PERIOD_CALL_PREDICATE}
             )`
        )
        .run(costCenterId, cleanCode);
      syncedCalls = syncInfo.changes;
    }
  })();
  logAudit(
    req.user!.username,
    'CREATE_ACCOUNT_CODE',
    'account_codes',
    newId,
    `Created account code ${cleanCode} (${d.description}, ${d.billable ? 'billable' : 'non-billable'}${syncedCalls > 0 ? `, synced ${syncedCalls} open calls` : ''})`
  );
  res.status(201).json({ id: newId, syncedCalls });
});

apiRouter.put('/organization/account-codes/:id', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid account code ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, code, cost_center_id FROM account_codes WHERE id = ?').get(id) as
    | { id: number; code: string; cost_center_id: number | null }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Account code not found.' });
    return;
  }
  const parsed = accountCodeMutationSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid account code configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.code.trim();
  const costCenterId = d.costCenterId ?? null;
  if (costCenterId !== null && !db.prepare('SELECT id FROM cost_centers WHERE id = ?').get(costCenterId)) {
    res.status(404).json({ error: 'Selected cost center not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM account_codes WHERE LOWER(code) = LOWER(?) AND id != ?').get(cleanCode, id)) {
    res.status(409).json({ error: `Account code "${cleanCode}" is already assigned to another entry.` });
    return;
  }
  let syncedCalls = 0;
  db.transaction(() => {
    db.prepare('UPDATE account_codes SET code = ?, description = ?, cost_center_id = ?, billable = ? WHERE id = ?').run(
      cleanCode,
      d.description,
      costCenterId,
      d.billable ? 1 : 0,
      id
    );
    if (costCenterId !== null) {
      const syncInfo = db
        .prepare(
          `UPDATE logical_calls
           SET cost_center_id = ?
           WHERE (LOWER(TRIM(COALESCE(account_code, ''))) = LOWER(?) OR LOWER(TRIM(COALESCE(account_code, ''))) = LOWER(?))
             AND (cost_center_id IS NULL OR cost_center_id = ?)
             AND id IN (
               SELECT lc.id FROM logical_calls lc
               LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
               WHERE ${OPEN_PERIOD_CALL_PREDICATE}
             )`
        )
        .run(costCenterId, cleanCode, existing.code, existing.cost_center_id ?? -1);
      syncedCalls = syncInfo.changes;
    } else if (existing.cost_center_id !== null) {
      const syncInfo = db
        .prepare(
          `UPDATE logical_calls
           SET cost_center_id = NULL
           WHERE (LOWER(TRIM(COALESCE(account_code, ''))) = LOWER(?) OR LOWER(TRIM(COALESCE(account_code, ''))) = LOWER(?))
             AND cost_center_id = ?
             AND id IN (
               SELECT lc.id FROM logical_calls lc
               LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
               WHERE ${OPEN_PERIOD_CALL_PREDICATE}
             )`
        )
        .run(cleanCode, existing.code, existing.cost_center_id);
      syncedCalls = syncInfo.changes;
    }
  })();
  logAudit(
    req.user!.username,
    'UPDATE_ACCOUNT_CODE',
    'account_codes',
    id,
    `Updated account code ${cleanCode} (${d.description}, ${d.billable ? 'billable' : 'non-billable'}${syncedCalls > 0 ? `, synced ${syncedCalls} open calls` : ''})`
  );
  res.json({ ok: true, syncedCalls });
});

apiRouter.delete('/organization/account-codes/:id', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid account code ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, code, description FROM account_codes WHERE id = ?').get(id) as
    | { id: number; code: string; description: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Account code not found.' });
    return;
  }
  db.prepare('DELETE FROM account_codes WHERE id = ?').run(id);
  logAudit(
    req.user!.username,
    'DELETE_ACCOUNT_CODE',
    'account_codes',
    id,
    `Deleted account code ${existing.code} (${existing.description})`
  );
  res.json({ deleted: true });
});

apiRouter.post('/organization/area-codes', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const schema = z.object({
    areaCode: z.string().trim().regex(/^0\d{1,3}$/, 'Area code must start with 0 followed by 1 to 3 digits.'),
    areaName: z.string().trim().min(2, 'Area name must be at least 2 characters.').max(80, 'Area name must be 80 characters or fewer.'),
    region: z.string().trim().min(2, 'Region must be at least 2 characters.').max(80, 'Region must be 80 characters or fewer.').optional().default('Custom Regional Area'),
    subscriberLength: z.number().int().min(5, 'Subscriber length must be between 5 and 9 digits.').max(9, 'Subscriber length must be between 5 and 9 digits.'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid area code definition', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  db.prepare(
    "INSERT OR REPLACE INTO area_codes (country, country_code, area_code, area_name, region, subscriber_length, verified, source_reference, status) VALUES ('Philippines', '63', ?, ?, ?, ?, 1, 'Added in Admin', 'active')"
  ).run(d.areaCode, d.areaName, d.region, d.subscriberLength);
  logAudit(req.user!.username, 'UPSERT_AREA_CODE', 'area_codes', d.areaCode, `${d.areaName} (${d.subscriberLength} digits)`);
  res.status(201).json({ ok: true });
});

apiRouter.post('/organization/employees', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    employeeCode: z.string().trim().min(2, 'Employee code must be at least 2 characters.').max(30, 'Employee code must be 30 characters or fewer.'),
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(80, 'Full name must be 80 characters or fewer.'),
    email: z.string().email('Please enter a valid email address.').optional().or(z.literal('')),
    departmentId: z.number().int().positive().nullable(),
    costCenterId: z.number().int().positive().nullable().optional(),
    siteId: z.number().int().positive(),
    pbxId: z.number().int().positive().optional(),
    extensionNumber: z.string().trim().min(2, 'Extension must be at least 2 characters.').max(16, 'Extension must be 16 characters or fewer.').optional().or(z.literal('')),
    effectiveFrom: z.string().refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' }).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid employee payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.employeeCode.trim();
  const cleanExt = d.extensionNumber?.trim() || '';
  if (db.prepare('SELECT id FROM employees WHERE LOWER(TRIM(employee_code)) = LOWER(?)').get(cleanCode)) {
    res.status(409).json({ error: `Employee code "${cleanCode}" already exists.` });
    return;
  }
  if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(d.siteId)) {
    res.status(404).json({ error: 'Target enterprise site not found.' });
    return;
  }
  if (d.departmentId !== null && !db.prepare('SELECT id FROM departments WHERE id = ?').get(d.departmentId)) {
    res.status(404).json({ error: 'Selected department not found.' });
    return;
  }
  if (d.costCenterId !== undefined && d.costCenterId !== null && !db.prepare('SELECT id FROM cost_centers WHERE id = ?').get(d.costCenterId)) {
    res.status(404).json({ error: 'Selected cost center not found.' });
    return;
  }
  if (d.pbxId && cleanExt && !db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }

  try {
    const result = db.transaction(() => {
      const newId = Number(
        db
          .prepare(
            'INSERT INTO employees (employee_code, full_name, email, department_id, cost_center_id, site_id) VALUES (?, ?, ?, ?, ?, ?)'
          )
          .run(cleanCode, d.fullName.trim(), d.email || null, d.departmentId, d.costCenterId ?? null, d.siteId)
          .lastInsertRowid
      );
      let resolvedCallCount = 0;
      if (d.pbxId && cleanExt) {
        const assignRes = assignExtensionToEmployee({
          pbxId: d.pbxId,
          extensionNumber: cleanExt,
          employeeId: newId,
          effectiveFrom: d.effectiveFrom,
          label: d.fullName.trim(),
          applyToHistoricalUnassigned: true,
          allowReassign: false,
        });
        resolvedCallCount = assignRes.resolvedCallCount;
      }
      return { empId: newId, resolvedCallCount };
    })();

    logAudit(
      req.user!.username,
      'CREATE_EMPLOYEE',
      'employees',
      result.empId,
      `${d.fullName} (${cleanCode})${cleanExt ? ` · Ext ${cleanExt}` : ''}`
    );
    res.status(201).json({ id: result.empId, resolvedCallCount: result.resolvedCallCount });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.put('/organization/employees/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid employee ID.' });
    return;
  }
  const existing = db
    .prepare('SELECT id, employee_code, full_name, department_id, cost_center_id, site_id FROM employees WHERE id = ?')
    .get(id) as
    | {
        id: number;
        employee_code: string;
        full_name: string;
        department_id: number | null;
        cost_center_id: number | null;
        site_id: number | null;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }

  const schema = z.object({
    employeeCode: z.string().trim().min(2, 'Employee code must be at least 2 characters.').max(30, 'Employee code must be 30 characters or fewer.'),
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(80, 'Full name must be 80 characters or fewer.'),
    email: z.string().email('Please enter a valid email address.').optional().or(z.literal('')),
    departmentId: z.number().int().positive('Please select a valid department.').nullable(),
    costCenterId: z.number().int().positive('Please select a valid cost center.').nullable().optional(),
    siteId: z.number().int().positive('Please select a valid site.'),
    pbxId: z.number().int().positive('Please select a valid PBX controller.').nullable().optional(),
    extensionNumber: z.string().trim().max(16, 'Extension number must be 16 characters or fewer.').optional().nullable(),
    effectiveFrom: z.string().refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' }).optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid employee update payload', issues: parsed.error.issues });
    return;
  }

  const d = parsed.data;
  const cleanCode = d.employeeCode.trim();
  const cleanName = d.fullName.trim();
  if (db.prepare('SELECT id FROM employees WHERE LOWER(TRIM(employee_code)) = LOWER(?) AND id != ?').get(cleanCode, id)) {
    res.status(409).json({ error: `Employee code "${cleanCode}" is already assigned to another employee.` });
    return;
  }
  if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(d.siteId)) {
    res.status(404).json({ error: 'Target enterprise site not found.' });
    return;
  }
  if (d.departmentId !== null && !db.prepare('SELECT id FROM departments WHERE id = ?').get(d.departmentId)) {
    res.status(404).json({ error: 'Selected department not found.' });
    return;
  }
  const nextCostCenterId = d.costCenterId === undefined ? existing.cost_center_id : d.costCenterId;
  if (nextCostCenterId !== null && !db.prepare('SELECT id FROM cost_centers WHERE id = ?').get(nextCostCenterId)) {
    res.status(404).json({ error: 'Selected cost center not found.' });
    return;
  }
  const nextExt = d.extensionNumber !== undefined ? (d.extensionNumber ?? '').trim() : undefined;
  if (nextExt !== undefined && nextExt !== '' && (nextExt.length < 2 || nextExt.length > 16)) {
    res.status(400).json({ error: 'Extension number must be between 2 and 16 characters.' });
    return;
  }
  if (nextExt && d.pbxId && !db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }

  try {
    const result = db.transaction(() => {
      db.prepare(
        'UPDATE employees SET employee_code = ?, full_name = ?, email = ?, department_id = ?, cost_center_id = ?, site_id = ? WHERE id = ?'
      ).run(cleanCode, cleanName, d.email ? d.email.trim() : null, d.departmentId, nextCostCenterId, d.siteId, id);

      // Sync open (non-locked) logical_calls department & cost_center when employee department/cost_center changes
      // (Never alters call_charges, centavo amounts, raw SMDR data, or finalized/locked billing periods)
      if (d.departmentId !== existing.department_id || nextCostCenterId !== existing.cost_center_id) {
        db.prepare(
          `UPDATE logical_calls
           SET department_id = ?,
               cost_center_id = CASE
                 WHEN account_code IS NOT NULL AND TRIM(account_code) != ''
                      AND EXISTS (SELECT 1 FROM account_codes ac WHERE LOWER(TRIM(ac.code)) = LOWER(TRIM(logical_calls.account_code)) AND ac.cost_center_id IS NOT NULL)
                   THEN cost_center_id
                 ELSE ?
               END
           WHERE employee_id = ?
             AND id IN (
               SELECT lc.id FROM logical_calls lc
               LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
               WHERE ${OPEN_PERIOD_CALL_PREDICATE}
             )`
        ).run(d.departmentId, nextCostCenterId, id);
      }

      let resolvedCallCount = 0;
      if (nextExt !== undefined) {
        const rawCandidateExts = db
          .prepare(
            `SELECT ea.id as assign_id, ext.id as ext_id, ext.pbx_id, ext.extension_number, ea.effective_from, ea.effective_to
             FROM extension_assignments ea
             JOIN extensions ext ON ext.id = ea.extension_id
             WHERE ea.employee_id = ?`
          )
          .all(id) as Array<{
          assign_id: number;
          ext_id: number;
          pbx_id: number;
          extension_number: string;
          effective_from: string;
          effective_to: string | null;
        }>;
        const currentActiveExts = rawCandidateExts.filter((row) => {
          const pbxToday = getPbxTodayIso(row.pbx_id);
          return (
            row.effective_from <= pbxToday &&
            (!row.effective_to || (row.effective_to >= row.effective_from && row.effective_to >= pbxToday))
          );
        });

        if (nextExt === '') {
          // Unassign active extensions if cleared explicitly
          for (const cur of currentActiveExts) {
            if (!d.pbxId || cur.pbx_id === d.pbxId) {
              unassignExtension({ extensionId: cur.ext_id });
            }
          }
        } else {
          const sitePbx = db
            .prepare('SELECT id FROM pbx_systems WHERE site_id = ? ORDER BY id ASC LIMIT 1')
            .get(d.siteId) as { id: number } | undefined;
          const targetPbxId = d.pbxId ?? currentActiveExts[0]?.pbx_id ?? sitePbx?.id ?? getDefaultPbxId();
          if (!targetPbxId) {
            throw new ExtensionValidationError('Select a PBX controller for extension assignment.');
          }
          const alreadyHolding = currentActiveExts.find(
            (cur) => cur.pbx_id === targetPbxId && cur.extension_number.trim() === nextExt
          );
          if (!alreadyHolding) {
            const effectiveDateCheck = d.effectiveFrom ?? getPbxTodayIso(targetPbxId);
            const activeTarget = getActiveExtensionAssignment(targetPbxId, nextExt, effectiveDateCheck);
            if (activeTarget && activeTarget.employeeId !== id) {
              throw new ExtensionAssignmentConflictError(
                `Extension ${nextExt} is already actively assigned to ${activeTarget.employeeName} on ${effectiveDateCheck}.`
              );
            }

            // Archive employee's previous active extension on this controller (or primary extension)
            const prevSamePbx = currentActiveExts.filter((cur) => cur.pbx_id === targetPbxId);
            const prevList = prevSamePbx.length > 0 ? prevSamePbx : currentActiveExts.slice(0, 1);
            for (const cur of prevList) {
              unassignExtension({ extensionId: cur.ext_id });
            }

            const assignRes = assignExtensionToEmployee({
              pbxId: targetPbxId,
              extensionNumber: nextExt,
              employeeId: id,
              effectiveFrom: d.effectiveFrom,
              label: cleanName,
              applyToHistoricalUnassigned: true,
              allowReassign: false,
            });
            resolvedCallCount = assignRes.resolvedCallCount;
          }
        }
      }

      return { resolvedCallCount };
    })();

    logAudit(
      req.user!.username,
      'UPDATE_EMPLOYEE',
      'employees',
      id,
      `Updated employee ${cleanName} (${cleanCode})${nextExt !== undefined ? ` · Ext ${nextExt || 'Unassigned'}` : ''}`
    );
    res.json({ ok: true, resolvedCallCount: result.resolvedCallCount });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.post('/organization/departments', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    siteId: z.number().int().positive('Please select a valid site.'),
    name: z.string().trim().min(2, 'Department name must be at least 2 characters.').max(80, 'Department name must be 80 characters or fewer.'),
    division: z.string().trim().min(2, 'Division must be at least 2 characters.').max(80, 'Division must be 80 characters or fewer.').default('Operations'),
    managerName: z.string().trim().max(80, 'Manager name must be 80 characters or fewer.').optional().or(z.literal('')),
    costCenterCode: z.string().trim().max(30, 'Cost center code must be 30 characters or fewer.').optional().or(z.literal('')),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid department details', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(d.siteId)) {
    res.status(404).json({ error: 'Target site not found.' });
    return;
  }
  const ccCode = d.costCenterCode?.trim().toUpperCase() || '';
  if (ccCode && db.prepare('SELECT id FROM cost_centers WHERE UPPER(code) = ?').get(ccCode)) {
    res.status(409).json({ error: `Cost center code "${ccCode}" already exists.` });
    return;
  }
  const deptId = db.transaction(() => {
    const ins = db
      .prepare('INSERT INTO departments (site_id, name, division, manager_name) VALUES (?, ?, ?, ?)')
      .run(d.siteId, d.name, d.division, d.managerName?.trim() || null);
    const id = Number(ins.lastInsertRowid);
    if (ccCode) {
      db.prepare('INSERT INTO cost_centers (code, name, department_id) VALUES (?, ?, ?)').run(ccCode, d.name, id);
    }
    return id;
  })();
  logAudit(req.user!.username, 'CREATE_DEPARTMENT', 'departments', deptId, `Created department ${d.name} (${d.division})`);
  res.status(201).json({ id: deptId });
});

apiRouter.put('/organization/departments/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid department ID.' });
    return;
  }
  if (!db.prepare('SELECT id FROM departments WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'Department not found.' });
    return;
  }
  const schema = z.object({
    siteId: z.number().int().positive('Please select a valid site.'),
    name: z.string().trim().min(2, 'Department name must be at least 2 characters.').max(80, 'Department name must be 80 characters or fewer.'),
    division: z.string().trim().min(2, 'Division must be at least 2 characters.').max(80, 'Division must be 80 characters or fewer.').default('Operations'),
    managerName: z.string().trim().max(80, 'Manager name must be 80 characters or fewer.').optional().or(z.literal('')),
    costCenterCode: z.string().trim().max(30, 'Cost center code must be 30 characters or fewer.').optional().or(z.literal('')),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid department details', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(d.siteId)) {
    res.status(404).json({ error: 'Target site not found.' });
    return;
  }
  const ccCode = d.costCenterCode?.trim().toUpperCase() || '';
  let unlinkedExistingCcId: number | null = null;
  if (ccCode) {
    const existingCc = db.prepare('SELECT id, department_id FROM cost_centers WHERE UPPER(code) = ?').get(ccCode) as
      | { id: number; department_id: number | null }
      | undefined;
    if (existingCc && existingCc.department_id !== null && existingCc.department_id !== id) {
      res.status(409).json({ error: `Cost center code "${ccCode}" is already assigned to another department.` });
      return;
    }
    if (existingCc && existingCc.department_id === null) {
      unlinkedExistingCcId = existingCc.id;
    }
  }
  db.transaction(() => {
    db.prepare('UPDATE departments SET site_id = ?, name = ?, division = ?, manager_name = ? WHERE id = ?').run(
      d.siteId,
      d.name,
      d.division,
      d.managerName?.trim() || null,
      id
    );
    if (ccCode) {
      const currentCc = db.prepare('SELECT id FROM cost_centers WHERE department_id = ? LIMIT 1').get(id) as
        | { id: number }
        | undefined;
      if (unlinkedExistingCcId !== null) {
        if (currentCc && currentCc.id !== unlinkedExistingCcId) {
          db.prepare('UPDATE cost_centers SET department_id = NULL WHERE id = ?').run(currentCc.id);
        }
        db.prepare('UPDATE cost_centers SET code = ?, name = ?, department_id = ? WHERE id = ?').run(
          ccCode,
          d.name,
          id,
          unlinkedExistingCcId
        );
      } else if (currentCc) {
        db.prepare('UPDATE cost_centers SET code = ?, name = ? WHERE id = ?').run(ccCode, d.name, currentCc.id);
      } else {
        db.prepare('INSERT INTO cost_centers (code, name, department_id) VALUES (?, ?, ?)').run(ccCode, d.name, id);
      }
    } else if (d.costCenterCode !== undefined) {
      db.prepare('UPDATE cost_centers SET department_id = NULL WHERE department_id = ?').run(id);
    }
  })();
  logAudit(req.user!.username, 'UPDATE_DEPARTMENT', 'departments', id, `Updated department ${d.name} (${d.division})`);
  res.json({ ok: true });
});

apiRouter.delete('/organization/departments/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid department ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, name FROM departments WHERE id = ?').get(id) as
    | { id: number; name: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Department not found.' });
    return;
  }
  const lockedDeptRef = hasLockedReferencesForEntity('department_id', id);
  if (lockedDeptRef.locked) {
    res.status(409).json({
      error: `Cannot delete department "${existing.name}" because ${lockedDeptRef.count} record(s) belong to a locked billing period${lockedDeptRef.periodCode ? ` (${lockedDeptRef.periodCode})` : ''}.`,
    });
    return;
  }
  db.transaction(() => {
    db.prepare('UPDATE users SET department_id = NULL WHERE department_id = ?').run(id);
    db.prepare('UPDATE employees SET department_id = NULL WHERE department_id = ?').run(id);
    db.prepare(
      `UPDATE logical_calls
       SET department_id = NULL
       WHERE department_id = ?
         AND id IN (
           SELECT lc.id FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         )`
    ).run(id);
    db.prepare(
      `UPDATE billing_adjustments
       SET department_id = NULL
       WHERE department_id = ?
         AND billing_period_id IN (SELECT id FROM billing_periods WHERE status != 'locked')`
    ).run(id);
    db.prepare('UPDATE cost_centers SET department_id = NULL WHERE department_id = ?').run(id);
    db.prepare('DELETE FROM departments WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_DEPARTMENT', 'departments', id, `Deleted department ${existing.name}`);
  res.json({ deleted: true });
});

apiRouter.post('/organization/cost-centers', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const schema = z.object({
    code: z.string().trim().min(2, 'Cost center code must be at least 2 characters.').max(30, 'Cost center code must be 30 characters or fewer.'),
    name: z.string().trim().min(2, 'Cost center name must be at least 2 characters.').max(100, 'Cost center name must be 100 characters or fewer.'),
    departmentId: z.number().int().positive('Please select a valid department.').nullable().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid cost center configuration.', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.code.trim().toUpperCase();
  const departmentId = d.departmentId ?? null;
  if (departmentId !== null && !db.prepare('SELECT id FROM departments WHERE id = ?').get(departmentId)) {
    res.status(404).json({ error: 'Selected department not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM cost_centers WHERE UPPER(code) = ?').get(cleanCode)) {
    res.status(409).json({ error: `Cost center code "${cleanCode}" already exists.` });
    return;
  }
  const info = db
    .prepare('INSERT INTO cost_centers (code, name, department_id) VALUES (?, ?, ?)')
    .run(cleanCode, d.name, departmentId);
  const newId = Number(info.lastInsertRowid);
  logAudit(req.user!.username, 'CREATE_COST_CENTER', 'cost_centers', newId, `Created cost center ${cleanCode} (${d.name})`);
  res.status(201).json({ id: newId });
});

apiRouter.put('/organization/cost-centers/:id', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid cost center ID.' });
    return;
  }
  if (!db.prepare('SELECT id FROM cost_centers WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'Cost center not found.' });
    return;
  }
  const schema = z.object({
    code: z.string().trim().min(2, 'Cost center code must be at least 2 characters.').max(30, 'Cost center code must be 30 characters or fewer.'),
    name: z.string().trim().min(2, 'Cost center name must be at least 2 characters.').max(100, 'Cost center name must be 100 characters or fewer.'),
    departmentId: z.number().int().positive('Please select a valid department.').nullable().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid cost center configuration.', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.code.trim().toUpperCase();
  const departmentId = d.departmentId ?? null;
  if (departmentId !== null && !db.prepare('SELECT id FROM departments WHERE id = ?').get(departmentId)) {
    res.status(404).json({ error: 'Selected department not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM cost_centers WHERE UPPER(code) = ? AND id != ?').get(cleanCode, id)) {
    res.status(409).json({ error: `Cost center code "${cleanCode}" is already assigned.` });
    return;
  }
  db.prepare('UPDATE cost_centers SET code = ?, name = ?, department_id = ? WHERE id = ?').run(cleanCode, d.name, departmentId, id);
  logAudit(req.user!.username, 'UPDATE_COST_CENTER', 'cost_centers', id, `Updated cost center ${cleanCode} (${d.name})`);
  res.json({ ok: true });
});

apiRouter.delete('/organization/cost-centers/:id', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid cost center ID.' });
    return;
  }
  const existing = db.prepare('SELECT id, code, name FROM cost_centers WHERE id = ?').get(id) as
    | { id: number; code: string; name: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Cost center not found.' });
    return;
  }
  const lockedCcRef = hasLockedReferencesForEntity('cost_center_id', id);
  if (lockedCcRef.locked) {
    res.status(409).json({
      error: `Cannot delete cost center "${existing.code}" because ${lockedCcRef.count} call record(s) belong to a locked billing period${lockedCcRef.periodCode ? ` (${lockedCcRef.periodCode})` : ''}.`,
    });
    return;
  }
  db.transaction(() => {
    db.prepare('UPDATE account_codes SET cost_center_id = NULL WHERE cost_center_id = ?').run(id);
    db.prepare('UPDATE employees SET cost_center_id = NULL WHERE cost_center_id = ?').run(id);
    db.prepare(
      `UPDATE logical_calls
       SET cost_center_id = NULL
       WHERE cost_center_id = ?
         AND id IN (
           SELECT lc.id FROM logical_calls lc
           LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
           WHERE ${OPEN_PERIOD_CALL_PREDICATE}
         )`
    ).run(id);
    db.prepare('DELETE FROM cost_centers WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_COST_CENTER', 'cost_centers', id, `Deleted cost center ${existing.code}`);
  res.json({ deleted: true });
});

apiRouter.post('/organization/extensions', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    pbxId: z.number().int().positive('Please select a valid PBX controller.'),
    extensionNumber: z.string().trim().min(2, 'Extension number must be at least 2 characters.').max(16, 'Extension number must be 16 characters or fewer.'),
    label: z.string().trim().max(80, 'Extension label must be 80 characters or fewer.').optional().or(z.literal('')),
    extensionType: z.enum(['station', 'hunt', 'fax', 'conference', 'hotdesk']).default('station'),
    employeeId: z.number().int().positive('Please select a valid employee.').nullable().optional(),
    effectiveFrom: z.string().refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' }).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid extension payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanExt = d.extensionNumber.trim();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'PBX controller not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM extensions WHERE pbx_id = ? AND TRIM(extension_number) = ?').get(d.pbxId, cleanExt)) {
    res.status(409).json({ error: `Extension ${cleanExt} already exists on this PBX controller.` });
    return;
  }
  if (d.employeeId && !db.prepare('SELECT id FROM employees WHERE id = ?').get(d.employeeId)) {
    res.status(404).json({ error: 'Selected employee not found.' });
    return;
  }

  try {
    const out = db.transaction(() => {
      const info = db
        .prepare('INSERT INTO extensions (pbx_id, extension_number, label, extension_type) VALUES (?, ?, ?, ?)')
        .run(d.pbxId, cleanExt, d.label?.trim() || cleanExt, d.extensionType);
      const extId = Number(info.lastInsertRowid);
      let resolvedCallCount = 0;
      if (d.employeeId) {
        const resAssign = assignExtensionToEmployee({
          pbxId: d.pbxId,
          extensionId: extId,
          extensionNumber: cleanExt,
          employeeId: d.employeeId,
          effectiveFrom: d.effectiveFrom,
          applyToHistoricalUnassigned: true,
          allowReassign: true,
        });
        resolvedCallCount = resAssign.resolvedCallCount;
      } else {
        syncUnknownExtensionRegistryState(d.pbxId, cleanExt);
      }
      return { extId, resolvedCallCount };
    })();
    logAudit(req.user!.username, 'CREATE_EXTENSION', 'extensions', out.extId, `Added ext ${cleanExt} on PBX #${d.pbxId}`);
    res.status(201).json({ id: out.extId, resolvedCallCount: out.resolvedCallCount });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.put('/organization/extensions/:id', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid extension ID.' });
    return;
  }
  const existing = db
    .prepare('SELECT id, pbx_id, extension_number, label, extension_type FROM extensions WHERE id = ?')
    .get(id) as
    | { id: number; pbx_id: number; extension_number: string; label: string | null; extension_type: string }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Extension not found.' });
    return;
  }

  const schema = z.object({
    pbxId: z.number().int().positive('Please select a valid PBX controller.'),
    extensionNumber: z.string().trim().min(2, 'Extension number must be at least 2 characters.').max(16, 'Extension number must be 16 characters or fewer.'),
    label: z.string().trim().max(80, 'Extension label must be 80 characters or fewer.').optional().or(z.literal('')),
    extensionType: z.enum(['station', 'hunt', 'fax', 'conference', 'hotdesk']).default('station'),
    employeeId: z.number().int().positive('Please select a valid employee.').nullable().optional(),
    effectiveFrom: z.string().refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' }).optional(),
    applyToHistoricalUnassigned: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid extension update payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanExt = d.extensionNumber.trim();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'PBX controller not found.' });
    return;
  }
  if (
    db
      .prepare('SELECT id FROM extensions WHERE pbx_id = ? AND TRIM(extension_number) = ? AND id != ?')
      .get(d.pbxId, cleanExt, id)
  ) {
    res.status(409).json({ error: `Extension ${cleanExt} already exists on this PBX controller.` });
    return;
  }
  if (d.employeeId !== undefined && d.employeeId !== null && !db.prepare('SELECT id FROM employees WHERE id = ?').get(d.employeeId)) {
    res.status(404).json({ error: 'Selected employee not found.' });
    return;
  }

  try {
    const out = db.transaction(() => {
      db.prepare('UPDATE extensions SET pbx_id = ?, extension_number = ?, label = ?, extension_type = ? WHERE id = ?').run(
        d.pbxId,
        cleanExt,
        d.label?.trim() || cleanExt,
        d.extensionType,
        id
      );

      let resolvedCallCount = 0;
      if (d.employeeId === null) {
        unassignExtension({ extensionId: id });
      } else if (d.employeeId !== undefined) {
        const resAssign = assignExtensionToEmployee({
          pbxId: d.pbxId,
          extensionId: id,
          extensionNumber: cleanExt,
          employeeId: d.employeeId,
          effectiveFrom: d.effectiveFrom,
          applyToHistoricalUnassigned: d.applyToHistoricalUnassigned ?? true,
          allowReassign: true,
        });
        resolvedCallCount = resAssign.resolvedCallCount;
      } else {
        // Keep active assignment synced with unknown_extensions if number/PBX changed
        syncUnknownExtensionRegistryState(d.pbxId, cleanExt);
      }

      if (existing.pbx_id !== d.pbxId || existing.extension_number.trim() !== cleanExt) {
        syncUnknownExtensionRegistryState(existing.pbx_id, existing.extension_number);
      }

      return { resolvedCallCount };
    })();

    logAudit(
      req.user!.username,
      'UPDATE_EXTENSION',
      'extensions',
      id,
      `Updated ext ${cleanExt} on PBX #${d.pbxId} (${d.extensionType})`
    );
    res.json({ ok: true, resolvedCallCount: out.resolvedCallCount });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.post('/organization/extensions/:id/assign', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid extension ID.' });
    return;
  }
  const schema = z.object({
    employeeId: z.number().int().positive(),
    effectiveFrom: z.string().refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' }).optional(),
    applyToHistoricalUnassigned: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Select a valid employee to assign.' });
    return;
  }
  const ext = db.prepare('SELECT id, pbx_id, extension_number FROM extensions WHERE id = ?').get(id) as
    | { id: number; pbx_id: number; extension_number: string }
    | undefined;
  if (!ext) {
    res.status(404).json({ error: 'Extension not found.' });
    return;
  }
  const emp = db.prepare('SELECT id, full_name FROM employees WHERE id = ?').get(parsed.data.employeeId) as
    | { id: number; full_name: string }
    | undefined;
  if (!emp) {
    res.status(404).json({ error: 'Employee not found.' });
    return;
  }
  try {
    const resAssign = db.transaction(() =>
      assignExtensionToEmployee({
        pbxId: ext.pbx_id,
        extensionId: id,
        extensionNumber: ext.extension_number,
        employeeId: emp.id,
        effectiveFrom: parsed.data.effectiveFrom,
        applyToHistoricalUnassigned: parsed.data.applyToHistoricalUnassigned ?? true,
        allowReassign: true,
      })
    )();
    logAudit(
      req.user!.username,
      'ASSIGN_EXTENSION',
      'extensions',
      id,
      `Assigned ext ${ext.extension_number} to ${emp.full_name} (effective ${resAssign.effectiveFrom}, resolved ${resAssign.resolvedCallCount} call(s))`
    );
    res.json({
      assigned: true,
      effectiveFrom: resAssign.effectiveFrom,
      resolvedCallCount: resAssign.resolvedCallCount,
    });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.post('/organization/extensions/:id/unassign', requireAuth, requireRole('System Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid extension ID.' });
    return;
  }
  const bodySchema = z.object({
    effectiveTo: z
      .string()
      .refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' })
      .optional(),
  });
  const parsedBody = bodySchema.safeParse(req.body ?? {});
  if (!parsedBody.success) {
    res.status(400).json({ error: 'Invalid unassignment date payload.', issues: parsedBody.error.issues });
    return;
  }
  const ext = db.prepare('SELECT id, pbx_id, extension_number FROM extensions WHERE id = ?').get(id) as
    | { id: number; pbx_id: number; extension_number: string }
    | undefined;
  if (!ext) {
    res.status(404).json({ error: 'Extension not found.' });
    return;
  }
  try {
    const out = db.transaction(() => unassignExtension({ extensionId: id, effectiveTo: parsedBody.data.effectiveTo }))();
    logAudit(
      req.user!.username,
      'UNASSIGN_EXTENSION',
      'extensions',
      id,
      `Closed ${out.closedCount} active assignment(s) for ext ${ext.extension_number} (effectiveTo ${out.effectiveTo})`
    );
    res.json({ unassigned: out.closedCount > 0, closedCount: out.closedCount, effectiveTo: out.effectiveTo });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.post('/organization/unknown-extensions/assign', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z
    .object({
      pbxId: z.number().int().positive(),
      extensionNumber: z.string().trim().min(2).max(16),
      employeeId: z.number().int().positive().optional(),
      newEmployee: z
        .object({
          fullName: z.string().trim().min(2).max(100),
          employeeCode: z.string().trim().min(2).max(30).optional(),
          email: z.string().trim().email().max(120).optional().or(z.literal('')),
          departmentId: z.number().int().positive().nullable().optional(),
          newDepartmentName: z.string().trim().min(2).max(80).optional(),
          newDepartmentDivision: z.string().trim().max(80).optional(),
          siteId: z.number().int().positive().optional(),
        })
        .optional(),
      effectiveFrom: z.string().refine(isValidCalendarIsoDate, { message: 'Invalid calendar date (expected YYYY-MM-DD).' }).optional(),
      label: z.string().trim().max(80).optional(),
      extensionType: z.enum(['station', 'hunt', 'fax', 'conference', 'hotdesk']).optional(),
    })
    .refine((data) => Boolean(data.employeeId) !== Boolean(data.newEmployee), {
      message: 'Provide either an existing employeeId or newEmployee details.',
    });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid extension assignment payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const pbx = db.prepare('SELECT id, site_id FROM pbx_systems WHERE id = ?').get(d.pbxId) as
    | { id: number; site_id: number }
    | undefined;
  if (!pbx) {
    res.status(404).json({ error: 'PBX controller not found.' });
    return;
  }

  let existingEmp: { id: number; full_name: string } | undefined;
  if (d.employeeId) {
    existingEmp = db.prepare('SELECT id, full_name FROM employees WHERE id = ?').get(d.employeeId) as
      | { id: number; full_name: string }
      | undefined;
    if (!existingEmp) {
      res.status(404).json({ error: 'Employee not found.' });
      return;
    }
  } else if (d.newEmployee) {
    const ne = d.newEmployee;
    const targetSiteId = ne.siteId ?? pbx.site_id;
    if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(targetSiteId)) {
      res.status(404).json({ error: 'Selected site not found.' });
      return;
    }
    if (ne.departmentId && !ne.newDepartmentName && !db.prepare('SELECT id FROM departments WHERE id = ?').get(ne.departmentId)) {
      res.status(404).json({ error: 'Selected department not found.' });
      return;
    }
    if (ne.employeeCode) {
      const code = ne.employeeCode.toUpperCase();
      if (db.prepare('SELECT id FROM employees WHERE LOWER(TRIM(employee_code)) = LOWER(?)').get(code)) {
        res.status(409).json({ error: `Employee code "${code}" already exists.` });
        return;
      }
    }
  }

  try {
    let targetEmployeeName = existingEmp?.full_name ?? '';
    let targetEmployeeId = existingEmp?.id ?? 0;
    let createdDepartmentId: number | null = null;
    let createdEmployee = false;

    const out = db.transaction(() => {
      if (d.newEmployee) {
        const ne = d.newEmployee;
        const targetSiteId = ne.siteId ?? pbx.site_id;
        let deptId: number | null = ne.departmentId ?? null;
        if (ne.newDepartmentName && ne.newDepartmentName.trim()) {
          const deptName = ne.newDepartmentName.trim();
          const existingDept = db
            .prepare('SELECT id FROM departments WHERE site_id = ? AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1')
            .get(targetSiteId, deptName) as { id: number } | undefined;
          if (existingDept) {
            deptId = existingDept.id;
          } else {
            const deptIns = db
              .prepare('INSERT INTO departments (site_id, name, division, manager_name) VALUES (?, ?, ?, ?)')
              .run(targetSiteId, deptName, (ne.newDepartmentDivision ?? '').trim() || 'Operations', '');
            deptId = Number(deptIns.lastInsertRowid);
            createdDepartmentId = deptId;
          }
        }
        let employeeCode = (ne.employeeCode ?? '').trim().toUpperCase();
        if (!employeeCode) {
          const sanitizedExt = d.extensionNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'EXT';
          const baseCode = `EMP-${sanitizedExt}`;
          let candidate = baseCode;
          let suffix = 1;
          while (db.prepare('SELECT id FROM employees WHERE LOWER(TRIM(employee_code)) = LOWER(?)').get(candidate)) {
            suffix += 1;
            candidate = `${baseCode}-${suffix}`;
          }
          employeeCode = candidate;
        }
        const empIns = db
          .prepare('INSERT INTO employees (employee_code, full_name, email, department_id, site_id) VALUES (?, ?, ?, ?, ?)')
          .run(employeeCode, ne.fullName.trim(), ne.email?.trim() || null, deptId, targetSiteId);
        targetEmployeeId = Number(empIns.lastInsertRowid);
        targetEmployeeName = ne.fullName.trim();
        createdEmployee = true;
      }

      return assignExtensionToEmployee({
        pbxId: d.pbxId,
        extensionNumber: d.extensionNumber,
        employeeId: targetEmployeeId,
        effectiveFrom: d.effectiveFrom,
        label: d.label || targetEmployeeName,
        extensionType: d.extensionType ?? 'station',
        applyToHistoricalUnassigned: true,
        allowReassign: true,
      });
    })();

    logAudit(
      req.user!.username,
      'RESOLVE_UNKNOWN_EXTENSION',
      'extensions',
      out.extensionId,
      `Assigned unknown ext ${out.extensionNumber} on PBX #${d.pbxId} to ${targetEmployeeName}${createdEmployee ? ' (new employee)' : ''}${createdDepartmentId ? ` (new dept #${createdDepartmentId})` : ''} (resolved ${out.resolvedCallCount} historical call(s))`
    );
    res.json({
      assigned: true,
      extensionId: out.extensionId,
      extensionNumber: out.extensionNumber,
      employeeId: targetEmployeeId,
      employeeName: targetEmployeeName,
      createdEmployee,
      createdDepartmentId,
      effectiveFrom: out.effectiveFrom,
      resolvedCallCount: out.resolvedCallCount,
    });
  } catch (err) {
    if (err instanceof ExtensionAssignmentConflictError) {
      res.status(409).json({ error: err.message });
      return;
    }
    if (err instanceof ExtensionValidationError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
  }
});

apiRouter.post('/organization/unknown-trunks/assign', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z
    .object({
      pbxId: z.number().int().positive(),
      trunkIdentifier: z.string().trim().min(1).max(20),
      description: z.string().trim().max(120).optional().default(''),
      trunkGroupId: z.number().int().positive().nullable().optional(),
      newTrunkGroup: z
        .object({
          groupCode: z.string().trim().min(2).max(24),
          name: z.string().trim().min(2).max(80),
          trunkType: z.enum(['public', 'private']).default('public'),
          tariffPlanId: z.number().int().positive().nullable().optional(),
        })
        .optional(),
    })
    .refine((data) => Boolean(data.newTrunkGroup) || data.trunkGroupId !== undefined, {
      message: 'Select an existing trunk group, pass null, or provide newTrunkGroup details.',
    });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid unknown trunk assignment payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanTrunkId = d.trunkIdentifier.toUpperCase();
  if (!db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'PBX controller not found.' });
    return;
  }
  if (db.prepare('SELECT id FROM trunks WHERE pbx_id = ? AND UPPER(TRIM(trunk_identifier)) = ?').get(d.pbxId, cleanTrunkId)) {
    res.status(409).json({ error: `Trunk identifier "${cleanTrunkId}" is already configured on this controller.` });
    return;
  }
  if (d.newTrunkGroup) {
    const grpCode = d.newTrunkGroup.groupCode.trim().toUpperCase();
    if (db.prepare('SELECT id FROM trunk_groups WHERE pbx_id = ? AND UPPER(group_code) = ?').get(d.pbxId, grpCode)) {
      res.status(409).json({ error: `Trunk group code "${grpCode}" already exists on this controller.` });
      return;
    }
    const effectivePlanId = d.newTrunkGroup.trunkType === 'private' ? null : (d.newTrunkGroup.tariffPlanId ?? null);
    if (effectivePlanId !== null && !db.prepare('SELECT id FROM tariff_plans WHERE id = ?').get(effectivePlanId)) {
      res.status(404).json({ error: 'Selected tariff plan not found.' });
      return;
    }
  } else if (d.trunkGroupId !== null && d.trunkGroupId !== undefined) {
    const tg = db.prepare('SELECT id, pbx_id FROM trunk_groups WHERE id = ?').get(d.trunkGroupId) as
      | { id: number; pbx_id: number }
      | undefined;
    if (!tg) {
      res.status(404).json({ error: 'Selected trunk group not found.' });
      return;
    }
    if (tg.pbx_id !== d.pbxId) {
      res.status(400).json({ error: 'Selected trunk group belongs to a different PBX controller.' });
      return;
    }
  }

  let trunkId = 0;
  let targetGroupId: number | null = d.trunkGroupId ?? null;
  let createdGroup = false;
  let syncedCalls = 0;
  db.transaction(() => {
    if (d.newTrunkGroup) {
      const grpCode = d.newTrunkGroup.groupCode.trim().toUpperCase();
      const effectivePlanId = d.newTrunkGroup.trunkType === 'private' ? null : (d.newTrunkGroup.tariffPlanId ?? null);
      const grpInfo = db
        .prepare(
          `INSERT INTO trunk_groups (
             pbx_id, group_code, name, trunk_type, tariff_plan_id,
             sip_host, pilot_did, channel_count, transport, notes
           ) VALUES (?, ?, ?, ?, ?, '', '', 0, 'UDP', '')`
        )
        .run(d.pbxId, grpCode, d.newTrunkGroup.name.trim(), d.newTrunkGroup.trunkType, effectivePlanId);
      targetGroupId = Number(grpInfo.lastInsertRowid);
      createdGroup = true;
    }
    const trunkInfo = db
      .prepare('INSERT INTO trunks (pbx_id, trunk_group_id, trunk_identifier, description) VALUES (?, ?, ?, ?)')
      .run(d.pbxId, targetGroupId, cleanTrunkId, d.description);
    trunkId = Number(trunkInfo.lastInsertRowid);

    const syncInfo = db
      .prepare(
        `UPDATE logical_calls
         SET trunk_group_id = ?
         WHERE pbx_id = ?
           AND UPPER(TRIM(COALESCE(trunk_identifier, ''))) = ?
           AND id IN (
             SELECT lc.id FROM logical_calls lc
             LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
             WHERE ${OPEN_PERIOD_CALL_PREDICATE}
           )`
      )
      .run(targetGroupId, d.pbxId, cleanTrunkId);
    syncedCalls = syncInfo.changes;
  })();

  logAudit(
    req.user!.username,
    'RESOLVE_UNKNOWN_TRUNK',
    'trunks',
    trunkId,
    `Tagged unknown trunk "${cleanTrunkId}" on PBX #${d.pbxId} to trunk group #${targetGroupId ?? 'Unassigned'}${createdGroup ? ' (new trunk group)' : ''} (synced ${syncedCalls} open calls)`
  );
  res.status(201).json({
    assigned: true,
    id: trunkId,
    trunkGroupId: targetGroupId,
    createdTrunkGroup: createdGroup,
    syncedCalls,
  });
});

apiRouter.post('/organization/unknown-account-codes/assign', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const schema = z.object({
    code: z.string().trim().min(1).max(30),
    description: z.string().trim().min(2).max(120),
    billable: z.boolean().default(true),
    costCenterId: z.number().int().positive().nullable().optional(),
    newCostCenter: z
      .object({
        code: z.string().trim().min(2).max(24),
        name: z.string().trim().min(2).max(80),
        departmentId: z.number().int().positive().nullable().optional(),
        newDepartmentName: z.string().trim().min(2).max(80).optional(),
        siteId: z.number().int().positive().optional(),
      })
      .optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid unknown account code payload', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const cleanCode = d.code.trim();
  if (db.prepare('SELECT id FROM account_codes WHERE LOWER(code) = LOWER(?)').get(cleanCode)) {
    res.status(409).json({ error: `Account code "${cleanCode}" already exists.` });
    return;
  }
  if (d.newCostCenter) {
    const ccCode = d.newCostCenter.code.trim().toUpperCase();
    if (db.prepare('SELECT id FROM cost_centers WHERE UPPER(code) = ?').get(ccCode)) {
      res.status(409).json({ error: `Cost center code "${ccCode}" already exists.` });
      return;
    }
    if (
      d.newCostCenter.departmentId &&
      !d.newCostCenter.newDepartmentName &&
      !db.prepare('SELECT id FROM departments WHERE id = ?').get(d.newCostCenter.departmentId)
    ) {
      res.status(404).json({ error: 'Selected department not found.' });
      return;
    }
    if (d.newCostCenter.newDepartmentName) {
      const siteId =
        d.newCostCenter.siteId ??
        (db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined)?.id;
      if (!siteId || !db.prepare('SELECT id FROM sites WHERE id = ?').get(siteId)) {
        res.status(400).json({ error: 'Create at least one site before adding a new department.' });
        return;
      }
    }
  } else if (d.costCenterId !== null && d.costCenterId !== undefined) {
    if (!db.prepare('SELECT id FROM cost_centers WHERE id = ?').get(d.costCenterId)) {
      res.status(404).json({ error: 'Selected cost center not found.' });
      return;
    }
  }

  let newId = 0;
  let targetCostCenterId: number | null = d.costCenterId ?? null;
  let targetDepartmentId: number | null = null;
  let createdCostCenter = false;
  let createdDepartmentId: number | null = null;
  let syncedCalls = 0;

  db.transaction(() => {
    if (d.newCostCenter) {
      const ncc = d.newCostCenter;
      let deptId: number | null = ncc.departmentId ?? null;
      if (ncc.newDepartmentName && ncc.newDepartmentName.trim()) {
        const siteId =
          ncc.siteId ??
          (db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number }).id;
        const deptName = ncc.newDepartmentName.trim();
        const existingDept = db
          .prepare('SELECT id FROM departments WHERE site_id = ? AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1')
          .get(siteId, deptName) as { id: number } | undefined;
        if (existingDept) {
          deptId = existingDept.id;
        } else {
          const deptIns = db
            .prepare('INSERT INTO departments (site_id, name, division, manager_name) VALUES (?, ?, ?, ?)')
            .run(siteId, deptName, 'Operations', '');
          deptId = Number(deptIns.lastInsertRowid);
          createdDepartmentId = deptId;
        }
      }
      const ccInfo = db
        .prepare('INSERT INTO cost_centers (code, name, department_id) VALUES (?, ?, ?)')
        .run(ncc.code.trim().toUpperCase(), ncc.name.trim(), deptId);
      targetCostCenterId = Number(ccInfo.lastInsertRowid);
      targetDepartmentId = deptId;
      createdCostCenter = true;
    } else if (targetCostCenterId !== null) {
      const ccRow = db
        .prepare('SELECT department_id FROM cost_centers WHERE id = ?')
        .get(targetCostCenterId) as { department_id: number | null } | undefined;
      targetDepartmentId = ccRow?.department_id ?? null;
    }

    const info = db
      .prepare('INSERT INTO account_codes (code, description, cost_center_id, billable) VALUES (?, ?, ?, ?)')
      .run(cleanCode, d.description, targetCostCenterId, d.billable ? 1 : 0);
    newId = Number(info.lastInsertRowid);

    if (targetCostCenterId !== null) {
      const syncInfo = db
        .prepare(
          `UPDATE logical_calls
           SET cost_center_id = COALESCE(cost_center_id, ?),
               department_id = COALESCE(department_id, ?)
           WHERE LOWER(TRIM(COALESCE(account_code, ''))) = LOWER(?)
             AND id IN (
               SELECT lc.id FROM logical_calls lc
               LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
               WHERE ${OPEN_PERIOD_CALL_PREDICATE}
             )`
        )
        .run(targetCostCenterId, targetDepartmentId, cleanCode);
      syncedCalls = syncInfo.changes;
    }
  })();

  logAudit(
    req.user!.username,
    'RESOLVE_UNKNOWN_ACCOUNT_CODE',
    'account_codes',
    newId,
    `Tagged unknown account code ${cleanCode} (${d.description}, ${d.billable ? 'billable' : 'non-billable'}${createdCostCenter ? ', new cost center' : ''}${createdDepartmentId ? `, new dept #${createdDepartmentId}` : ''}${syncedCalls > 0 ? `, synced ${syncedCalls} open calls` : ''})`
  );
  res.status(201).json({
    assigned: true,
    id: newId,
    costCenterId: targetCostCenterId,
    createdCostCenter,
    createdDepartmentId,
    syncedCalls,
  });
});

apiRouter.post('/organization/employees/import', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    rowsText: z.string().min(1, 'Paste at least one CSV or TSV employee row to import.').max(200000, 'Import payload exceeds the 200 KB limit.'),
    siteId: z.number().int().positive('Please select a valid target site.'),
    pbxId: z.number().int().positive().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid CSV/TSV import payload.' });
    return;
  }
  const { rowsText, siteId, pbxId } = parsed.data;
  if (!db.prepare('SELECT id FROM sites WHERE id = ?').get(siteId)) {
    res.status(404).json({ error: 'Target site not found.' });
    return;
  }
  if (pbxId && !db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(pbxId)) {
    res.status(404).json({ error: 'Target PBX controller not found.' });
    return;
  }

  const lines = rowsText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let imported = 0;
  let skipped = 0;
  const errors: string[] = [];

  db.transaction(() => {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (i === 0 && /employee.?code|full.?name/i.test(line)) {
        continue;
      }
      const cols = parseDelimitedRow(line, line.includes('\t') ? '\t' : ',');
      const [rawCode, rawName, rawEmail, deptName, rawExtNum] = cols;
      const employeeCode = (rawCode ?? '').toUpperCase();
      const fullName = rawName ?? '';
      const email = rawEmail ?? '';
      const extNum = rawExtNum ?? '';

      if (!employeeCode || !fullName) {
        skipped++;
        errors.push(`Line ${i + 1}: Missing employeeCode or fullName.`);
        continue;
      }
      if (employeeCode.length < 2 || employeeCode.length > 30 || fullName.length < 2 || fullName.length > 100) {
        skipped++;
        errors.push(`Line ${i + 1}: employeeCode (2–30 chars) or fullName (2–100 chars) out of bounds.`);
        continue;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        skipped++;
        errors.push(`Line ${i + 1}: Invalid email "${email}".`);
        continue;
      }
      if (pbxId && extNum && (extNum.length < 2 || extNum.length > 16)) {
        skipped++;
        errors.push(`Line ${i + 1}: Extension "${extNum}" must be 2–16 characters.`);
        continue;
      }
      if (db.prepare('SELECT id FROM employees WHERE LOWER(TRIM(employee_code)) = LOWER(?)').get(employeeCode)) {
        skipped++;
        errors.push(`Line ${i + 1}: Duplicate employee code "${employeeCode}".`);
        continue;
      }
      if (pbxId && extNum) {
        const conflict = getActiveExtensionAssignment(pbxId, extNum);
        if (conflict) {
          skipped++;
          errors.push(`Line ${i + 1}: Extension ${extNum} is already assigned to ${conflict.employeeName}.`);
          continue;
        }
      }

      db.exec('SAVEPOINT emp_import_row');
      try {
        let deptId: number | null = null;
        if (deptName) {
          const existingDept = db
            .prepare('SELECT id FROM departments WHERE LOWER(name) = LOWER(?) LIMIT 1')
            .get(deptName) as { id: number } | undefined;
          if (existingDept) {
            deptId = existingDept.id;
          } else {
            const deptIns = db
              .prepare("INSERT INTO departments (site_id, name, division) VALUES (?, ?, 'Operations')")
              .run(siteId, deptName);
            deptId = Number(deptIns.lastInsertRowid);
          }
        }
        const empIns = db
          .prepare('INSERT INTO employees (employee_code, full_name, email, department_id, site_id) VALUES (?, ?, ?, ?, ?)')
          .run(employeeCode, fullName, email || null, deptId, siteId);
        const empId = Number(empIns.lastInsertRowid);

        if (pbxId && extNum) {
          assignExtensionToEmployee({
            pbxId,
            extensionNumber: extNum,
            employeeId: empId,
            label: fullName,
            applyToHistoricalUnassigned: true,
            allowReassign: false,
          });
        }
        db.exec('RELEASE SAVEPOINT emp_import_row');
        imported++;
      } catch (rowErr) {
        db.exec('ROLLBACK TO SAVEPOINT emp_import_row');
        db.exec('RELEASE SAVEPOINT emp_import_row');
        skipped++;
        errors.push(
          `Line ${i + 1}: ${rowErr instanceof Error ? rowErr.message : 'Unable to import employee row.'}`
        );
      }
    }
  })();

  logAudit(req.user!.username, 'IMPORT_EMPLOYEES', 'employees', null, `Bulk imported ${imported} employee(s), skipped ${skipped}`);
  res.status(201).json({ imported, skipped, errors: errors.slice(0, 20) });
});

// Reports & Exports
apiRouter.get('/reports/catalog', requireAuth, (req, res) => {
  const deptScope = getDepartmentScope(req.user);
  const jobs = deptScope.scoped
    ? deptScope.departmentId
      ? (db
          .prepare(
            `SELECT * FROM report_jobs
             WHERE json_valid(filters_json) = 1
               AND json_extract(filters_json, '$.departmentId') = ?
               AND COALESCE(json_extract(filters_json, '$.departmentUnassigned'), 0) = 0
             ORDER BY id DESC LIMIT 30`
          )
          .all(deptScope.departmentId) as Array<{
          id: number;
          filters_json: string;
          [key: string]: unknown;
        }>)
      : []
    : (db.prepare('SELECT * FROM report_jobs ORDER BY id DESC LIMIT 30').all() as Array<{
        id: number;
        filters_json: string;
        [key: string]: unknown;
      }>);
  const allSchedules = db.prepare('SELECT * FROM report_schedules ORDER BY id DESC').all() as Array<{
    id: number;
    filters_json?: string;
    filters_verified?: number;
    [key: string]: unknown;
  }>;
  const filteredSchedules = deptScope.scoped
    ? allSchedules.filter((s) => {
        if (!deptScope.departmentId) return false;
        try {
          const parsed = JSON.parse(s.filters_json || '{}') as { departmentId?: number; departmentUnassigned?: boolean };
          return !parsed.departmentUnassigned && parsed.departmentId === deptScope.departmentId;
        } catch {
          return false;
        }
      })
    : allSchedules;
  const schedules = filteredSchedules.map((s) => ({
    ...s,
    needsFilterReview: Number(s.filters_verified ?? 0) === 0,
  }));
  const sites = db.prepare('SELECT id, name, site_code FROM sites ORDER BY id ASC').all();
  const departments = deptScope.scoped
    ? deptScope.departmentId
      ? db.prepare('SELECT id, name, division FROM departments WHERE id = ? ORDER BY name ASC').all(deptScope.departmentId)
      : []
    : db.prepare('SELECT id, name, division FROM departments ORDER BY name ASC').all();
  res.json({
    catalog: REPORT_CATALOG,
    groupOptions: REPORT_GROUP_OPTIONS,
    sites,
    departments,
    jobs: jobs.slice(0, 30),
    schedules,
    schedulerStatus: getReportDeliveryStatus(),
  });
});

apiRouter.post('/reports/preview', requireAuth, (req, res) => {
  const reportType = String(req.body?.reportType || 'detailed_calls');
  if (!REPORT_ID_SET.has(reportType)) {
    res.status(400).json({ error: `Unsupported report type "${reportType}".` });
    return;
  }
  const rawStartDate = req.body?.startDate;
  if (rawStartDate !== undefined && rawStartDate !== null && rawStartDate !== '' && !isValidIsoDate(rawStartDate)) {
    res.status(400).json({ error: 'Invalid startDate filter (expected YYYY-MM-DD).' });
    return;
  }
  const rawEndDate = req.body?.endDate;
  if (rawEndDate !== undefined && rawEndDate !== null && rawEndDate !== '' && !isValidIsoDate(rawEndDate)) {
    res.status(400).json({ error: 'Invalid endDate filter (expected YYYY-MM-DD).' });
    return;
  }
  const rawLimit = req.body?.limit;
  let previewLimit = 200;
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    const parsedLimit = parsePositiveInt(rawLimit);
    if (!parsedLimit) {
      res.status(400).json({ error: 'Invalid preview limit parameter.' });
      return;
    }
    previewLimit = Math.min(500, parsedLimit);
  }
  const rawOffset = req.body?.offset;
  let previewOffset = 0;
  if (rawOffset !== undefined && rawOffset !== null && rawOffset !== '') {
    const parsedOffset = parseNonNegativeInt(rawOffset);
    if (parsedOffset === null) {
      res.status(400).json({ error: 'Invalid preview offset parameter.' });
      return;
    }
    previewOffset = parsedOffset;
  }

  const deptScope = getDepartmentScope(req.user);
  let normalizedFilters;
  try {
    normalizedFilters = normalizeReportFilters(req.body as Record<string, unknown>, {
      includeDates: true,
      departmentScoped: deptScope.scoped,
      forcedDepartmentId: deptScope.departmentId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid report filter criteria.';
    res.status(msg.includes('Department-scoped users') ? 403 : 400).json({ error: msg });
    return;
  }

  const dataset = buildReportDataset(reportType, normalizedFilters, { maxRows: previewLimit, offset: previewOffset });
  res.json(dataset);
});

apiRouter.post('/reports/drilldown', requireAuth, (req, res) => {
  const reportType = String(req.body?.reportType || 'detailed_calls');
  if (!REPORT_ID_SET.has(reportType)) {
    res.status(400).json({ error: `Unsupported report type "${reportType}".` });
    return;
  }
  const rawStartDate = req.body?.startDate;
  if (rawStartDate !== undefined && rawStartDate !== null && rawStartDate !== '' && !isValidIsoDate(rawStartDate)) {
    res.status(400).json({ error: 'Invalid startDate filter (expected YYYY-MM-DD).' });
    return;
  }
  const rawEndDate = req.body?.endDate;
  if (rawEndDate !== undefined && rawEndDate !== null && rawEndDate !== '' && !isValidIsoDate(rawEndDate)) {
    res.status(400).json({ error: 'Invalid endDate filter (expected YYYY-MM-DD).' });
    return;
  }
  const rawTrunkGroupId = req.body?.trunkGroupId;
  const trunkGroupId =
    rawTrunkGroupId !== undefined && rawTrunkGroupId !== null && rawTrunkGroupId !== ''
      ? parsePositiveInt(rawTrunkGroupId)
      : undefined;
  if (rawTrunkGroupId !== undefined && rawTrunkGroupId !== null && rawTrunkGroupId !== '' && !trunkGroupId) {
    res.status(400).json({ error: 'Invalid trunkGroupId filter.' });
    return;
  }
  const rawTrunkIdentifier =
    typeof req.body?.trunkIdentifier === 'string' && req.body.trunkIdentifier.trim()
      ? req.body.trunkIdentifier.trim().slice(0, 40)
      : undefined;

  let page = 1;
  if (req.body?.page !== undefined && req.body?.page !== '') {
    const p = parsePositiveInt(req.body.page);
    if (!p) {
      res.status(400).json({ error: 'Invalid page parameter.' });
      return;
    }
    page = p;
  }
  let limit = 50;
  if (req.body?.limit !== undefined && req.body?.limit !== '') {
    const l = parsePositiveInt(req.body.limit);
    if (!l) {
      res.status(400).json({ error: 'Invalid limit parameter.' });
      return;
    }
    limit = l;
  }

  const deptScope = getDepartmentScope(req.user);
  let normalizedFilters;
  try {
    normalizedFilters = normalizeReportFilters(req.body as Record<string, unknown>, {
      includeDates: true,
      departmentScoped: deptScope.scoped,
      forcedDepartmentId: deptScope.departmentId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid drilldown filter criteria.';
    res.status(msg.includes('Department-scoped users') ? 403 : 400).json({ error: msg });
    return;
  }

  const result = queryReportDrilldownCalls({
    reportType,
    filters: {
      ...normalizedFilters,
      trunkGroupId: trunkGroupId ?? undefined,
      trunkIdentifier: rawTrunkIdentifier,
    },
    page,
    limit,
  });

  res.json(result);
});

apiRouter.post('/reports/generate', requireAuth, asyncHandler(async (req, res) => {
  const schema = z.object({
    reportType: z.string().min(2),
    format: z.enum(['csv', 'xlsx', 'pdf']),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    siteId: z.number().int().positive().optional(),
    departmentId: z.union([z.number().int().positive(), z.literal('unassigned')]).optional(),
    departmentUnassigned: z.boolean().optional(),
    direction: z.string().optional(),
    destinationType: z.string().optional(),
    trunkKey: z.string().optional(),
    search: z.string().max(80).optional(),
    groupBy: z.string().optional(),
    viewMode: z.enum(['standard', 'usage', 'cost']).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success || !REPORT_ID_SET.has(parsed.data.reportType)) {
    res.status(400).json({ error: 'Invalid report request or unknown report template.' });
    return;
  }
  if (parsed.data.startDate && !isValidIsoDate(parsed.data.startDate)) {
    res.status(400).json({ error: 'Invalid startDate filter (expected YYYY-MM-DD).' });
    return;
  }
  if (parsed.data.endDate && !isValidIsoDate(parsed.data.endDate)) {
    res.status(400).json({ error: 'Invalid endDate filter (expected YYYY-MM-DD).' });
    return;
  }
  const deptScope = getDepartmentScope(req.user);
  let normalizedFilters;
  try {
    normalizedFilters = normalizeReportFilters(parsed.data as unknown as Record<string, unknown>, {
      includeDates: true,
      departmentScoped: deptScope.scoped,
      forcedDepartmentId: deptScope.departmentId,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid report filter configuration.';
    res.status(msg.includes('Department-scoped users') ? 403 : 400).json({ error: msg });
    return;
  }
  if (!normalizedFilters.viewMode) {
    normalizedFilters.viewMode = 'standard';
  }
  const result = await writeReportExportFile({
    reportType: parsed.data.reportType,
    format: parsed.data.format,
    filters: normalizedFilters,
    generatedBy: req.user!.username,
  });
  logAudit(req.user!.username, 'GENERATE_REPORT', 'report_jobs', result.jobId, `Exported ${result.fileName} (${result.rowCount} rows)`);
  res.json(result);
}));

const scheduleFilterSchema = z.object({
  siteId: z.number().int().positive().optional(),
  departmentId: z.union([z.number().int().positive(), z.literal('unassigned')]).optional(),
  departmentUnassigned: z.boolean().optional(),
  direction: z.string().optional(),
  destinationType: z.string().optional(),
  trunkKey: z.string().optional(),
  search: z.string().max(80).optional(),
  groupBy: z.string().optional(),
  viewMode: z.enum(['standard', 'usage', 'cost']).optional(),
});

apiRouter.post('/reports/schedules', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2, 'Schedule name must be at least 2 characters.').max(100, 'Schedule name must be 100 characters or fewer.'),
    reportType: z.string().trim().min(2, 'Report type is required.'),
    frequency: z.string().trim().min(2, 'Schedule frequency is required.').max(80, 'Schedule frequency must be 80 characters or fewer.'),
    format: z.enum(['csv', 'xlsx', 'pdf']).default('pdf'),
    recipients: z.string().trim().max(200, 'Recipients list must be 200 characters or fewer.').default(''),
    deliveryChannel: z.enum(['email', 'webhook', 'both', 'archive_only']).optional().default('email'),
    timezone: z.string().trim().min(2, 'Timezone must be at least 2 characters.').max(80, 'Timezone must be 80 characters or fewer.').optional(),
    filters: scheduleFilterSchema.optional(),
    enabled: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid scheduled report configuration.', issues: parsed.error.issues });
    return;
  }
  if (!REPORT_ID_SET.has(parsed.data.reportType)) {
    res.status(400).json({ error: `Unknown report type "${parsed.data.reportType}".` });
    return;
  }
  const d = parsed.data;
  if (d.deliveryChannel === 'email' || d.deliveryChannel === 'both') {
    const emailCheck = validateEmailListStrict(d.recipients);
    if (!emailCheck.valid || emailCheck.emails.length === 0) {
      res.status(400).json({
        error:
          emailCheck.invalid.length > 0
            ? `Invalid recipient email address(es): ${emailCheck.invalid.join(', ')}`
            : 'Provide at least one valid recipient email for email delivery.',
      });
      return;
    }
  } else if (d.recipients.trim().length > 0) {
    const emailCheck = validateEmailListStrict(d.recipients);
    if (!emailCheck.valid) {
      res.status(400).json({ error: `Invalid recipient email address(es): ${emailCheck.invalid.join(', ')}` });
      return;
    }
  }
  let parsedFrequency;
  try {
    parsedFrequency = parseScheduleFrequency(d.frequency);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid schedule cadence.' });
    return;
  }
  const resolvedTz = d.timezone ? d.timezone.trim() : getEnterpriseDefaultTimeZone();
  if (!isValidIanaTimeZone(resolvedTz)) {
    res.status(400).json({ error: `Invalid schedule timezone "${resolvedTz}".` });
    return;
  }

  const deptScope = getDepartmentScope(req.user);
  let scopedFilters;
  try {
    scopedFilters = normalizeReportFilters((d.filters ?? {}) as Record<string, unknown>, {
      includeDates: false,
      departmentScoped: deptScope.scoped,
      forcedDepartmentId: deptScope.departmentId,
      rejectScopedUnassigned: true,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid scheduled report filters.';
    res.status(msg.includes('Department-scoped users') ? 403 : 400).json({ error: msg });
    return;
  }

  const nextRunAt = computeNextRunAfter(parsedFrequency, resolvedTz, new Date(), false).toISOString();
  const deliveryStatusInfo = getReportDeliveryStatus();
  const initialDeliveryStatus =
    d.deliveryChannel === 'archive_only'
      ? 'saved_only'
      : deliveryStatusInfo.deliveryConfigured
        ? 'pending'
        : 'saved_only';

  const ins = db
    .prepare(
      `INSERT INTO report_schedules (
        name, report_type, frequency, format, recipients, delivery_channel, timezone, filters_json, filters_verified, enabled, next_run_at, delivery_status, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
    )
    .run(
      d.name,
      d.reportType,
      d.frequency,
      d.format,
      d.recipients,
      d.deliveryChannel,
      resolvedTz,
      JSON.stringify(scopedFilters),
      d.enabled ? 1 : 0,
      nextRunAt,
      initialDeliveryStatus,
      req.user!.username
    );
  const scheduleId = Number(ins.lastInsertRowid);
  logAudit(req.user!.username, 'CREATE_REPORT_SCHEDULE', 'report_schedules', scheduleId, `Created schedule "${d.name}" (${d.frequency}, ${resolvedTz}, ${d.deliveryChannel})`);
  res.status(201).json({
    id: scheduleId,
    timezone: resolvedTz,
    filters: scopedFilters,
    filters_verified: 1,
    needsFilterReview: false,
    delivery_channel: d.deliveryChannel,
    next_run_at: nextRunAt,
    delivery_status: initialDeliveryStatus,
    schedulerStatus: deliveryStatusInfo,
  });
});

apiRouter.put('/reports/schedules/:id', requireAuth, requireRole('System Administrator', 'Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid schedule ID.' });
    return;
  }
  const existing = db
    .prepare(
      'SELECT id, name, frequency, recipients, delivery_channel, timezone, filters_json, filters_verified, enabled, next_run_at FROM report_schedules WHERE id = ?'
    )
    .get(id) as
    | {
        id: number;
        name: string;
        frequency: string;
        recipients: string | null;
        delivery_channel: string | null;
        timezone: string | null;
        filters_json: string | null;
        filters_verified: number;
        enabled: number;
        next_run_at: string | null;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Report schedule not found.' });
    return;
  }
  const deptScope = getDepartmentScope(req.user);
  if (deptScope.scoped) {
    let existingDeptId: number | null = null;
    let existingUnassigned = false;
    try {
      const parsedExisting = JSON.parse(existing.filters_json || '{}') as { departmentId?: number; departmentUnassigned?: boolean };
      existingDeptId = typeof parsedExisting.departmentId === 'number' ? parsedExisting.departmentId : null;
      existingUnassigned = Boolean(parsedExisting.departmentUnassigned);
    } catch {
      existingDeptId = null;
    }
    if (!deptScope.departmentId || existingUnassigned || existingDeptId !== deptScope.departmentId) {
      res.status(403).json({ error: 'Access denied to report schedule outside your department.' });
      return;
    }
  }

  const schema = z.object({
    enabled: z.boolean().optional(),
    frequency: z.string().trim().min(2, 'Schedule frequency is required.').max(80, 'Schedule frequency must be 80 characters or fewer.').optional(),
    recipients: z.string().trim().max(200, 'Recipients list must be 200 characters or fewer.').optional(),
    deliveryChannel: z.enum(['email', 'webhook', 'both', 'archive_only']).optional(),
    timezone: z.string().trim().min(2, 'Timezone must be at least 2 characters.').max(80, 'Timezone must be 80 characters or fewer.').optional(),
    filters: scheduleFilterSchema.optional(),
    verifyFilters: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid report schedule update.', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  const nextFrequency = d.frequency ?? existing.frequency;
  let parsedFreq;
  try {
    parsedFreq = parseScheduleFrequency(nextFrequency);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid schedule cadence.' });
    return;
  }
  const nextTz = d.timezone ?? existing.timezone ?? getEnterpriseDefaultTimeZone();
  if (!isValidIanaTimeZone(nextTz)) {
    res.status(400).json({ error: `Invalid schedule timezone "${nextTz}".` });
    return;
  }
  const nextChannel = d.deliveryChannel ?? existing.delivery_channel ?? 'email';
  const nextRecipients = d.recipients !== undefined ? d.recipients : (existing.recipients ?? '');
  if (nextChannel === 'email' || nextChannel === 'both') {
    const emailCheck = validateEmailListStrict(nextRecipients);
    if (!emailCheck.valid || emailCheck.emails.length === 0) {
      res.status(400).json({
        error:
          emailCheck.invalid.length > 0
            ? `Invalid recipient email address(es): ${emailCheck.invalid.join(', ')}`
            : 'Provide at least one valid recipient email for email delivery.',
      });
      return;
    }
  } else if (d.recipients !== undefined && d.recipients.trim().length > 0) {
    const emailCheck = validateEmailListStrict(d.recipients);
    if (!emailCheck.valid) {
      res.status(400).json({ error: `Invalid recipient email address(es): ${emailCheck.invalid.join(', ')}` });
      return;
    }
  }

  let nextFiltersJson = existing.filters_json ?? '{}';
  let nextFiltersVerified = existing.filters_verified ?? 0;
  if (d.filters !== undefined) {
    try {
      const normalized = normalizeReportFilters(d.filters as Record<string, unknown>, {
        includeDates: false,
        departmentScoped: deptScope.scoped,
        forcedDepartmentId: deptScope.departmentId,
        rejectScopedUnassigned: true,
      });
      nextFiltersJson = JSON.stringify(normalized);
      nextFiltersVerified = 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid scheduled report filters.';
      res.status(msg.includes('Department-scoped users') ? 403 : 400).json({ error: msg });
      return;
    }
  } else if (d.verifyFilters === true) {
    nextFiltersVerified = 1;
  }

  const nextEnabled = d.enabled !== undefined ? (d.enabled ? 1 : 0) : existing.enabled;
  const nextRunAt =
    d.frequency !== undefined || d.timezone !== undefined || (!existing.next_run_at && nextEnabled === 1)
      ? computeNextRunAfter(parsedFreq, nextTz, new Date(), false).toISOString()
      : existing.next_run_at;

  db.prepare(
    'UPDATE report_schedules SET enabled = ?, frequency = ?, recipients = COALESCE(?, recipients), delivery_channel = COALESCE(?, delivery_channel), timezone = ?, filters_json = ?, filters_verified = ?, next_run_at = ? WHERE id = ?'
  ).run(nextEnabled, nextFrequency, d.recipients ?? null, d.deliveryChannel ?? null, nextTz, nextFiltersJson, nextFiltersVerified, nextRunAt, id);
  logAudit(
    req.user!.username,
    'UPDATE_REPORT_SCHEDULE',
    'report_schedules',
    id,
    `${existing.name} set to ${nextEnabled ? 'Active' : 'Paused'}${d.deliveryChannel ? ` (${d.deliveryChannel})` : ''}`
  );
  res.json({
    ok: true,
    enabled: Boolean(nextEnabled),
    next_run_at: nextRunAt,
    timezone: nextTz,
    delivery_channel: nextChannel,
    filters_json: nextFiltersJson,
    filters_verified: nextFiltersVerified,
    needsFilterReview: nextFiltersVerified === 0,
  });
});

apiRouter.post(
  '/reports/schedules/:id/run',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator'),
  asyncHandler(async (req, res) => {
    if (isDatabaseRestoreInProgress()) {
      res.status(409).json({ error: 'A database restore is in progress. Please wait and try again.' });
      return;
    }
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid schedule ID.' });
      return;
    }
    const existing = db
      .prepare('SELECT id, name, filters_json FROM report_schedules WHERE id = ?')
      .get(id) as { id: number; name: string; filters_json: string | null } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Report schedule not found.' });
      return;
    }
    const deptScope = getDepartmentScope(req.user);
    if (deptScope.scoped) {
      let existingDeptId: number | null = null;
      let existingUnassigned = false;
      try {
        const parsedExisting = JSON.parse(existing.filters_json || '{}') as { departmentId?: number; departmentUnassigned?: boolean };
        existingDeptId = typeof parsedExisting.departmentId === 'number' ? parsedExisting.departmentId : null;
        existingUnassigned = Boolean(parsedExisting.departmentUnassigned);
      } catch {
        existingDeptId = null;
      }
      if (!deptScope.departmentId || existingUnassigned || existingDeptId !== deptScope.departmentId) {
        res.status(403).json({ error: 'Access denied to report schedule outside your department.' });
        return;
      }
    }
    const outcome = await runReportScheduleNow(id, { triggeredBy: req.user!.username });
    logAudit(
      req.user!.username,
      'RUN_REPORT_SCHEDULE_MANUAL',
      'report_schedules',
      id,
      `Manual run of "${existing.name}": ${outcome.status} (${outcome.deliveryStatus})`
    );
    res.json(outcome);
  })
);

apiRouter.get('/reports/schedules/:id/runs', requireAuth, (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid schedule ID.' });
    return;
  }
  const schedule = db.prepare('SELECT id, name, filters_json FROM report_schedules WHERE id = ?').get(id) as
    | { id: number; name: string; filters_json: string | null }
    | undefined;
  if (!schedule) {
    res.status(404).json({ error: 'Report schedule not found.' });
    return;
  }
  const deptScope = getDepartmentScope(req.user);
  if (deptScope.scoped) {
    let schedDeptId: number | null = null;
    let schedUnassigned = false;
    try {
      const parsed = JSON.parse(schedule.filters_json || '{}') as { departmentId?: number; departmentUnassigned?: boolean };
      schedDeptId = parsed.departmentId ?? null;
      schedUnassigned = Boolean(parsed.departmentUnassigned);
    } catch {
      schedDeptId = null;
    }
    if (!deptScope.departmentId || schedUnassigned || schedDeptId !== deptScope.departmentId) {
      res.status(403).json({ error: 'Access denied to report schedule run history outside your department.' });
      return;
    }
  }
  const runs = db
    .prepare(
      `SELECT r.*, j.file_name, j.row_count
       FROM report_schedule_runs r
       LEFT JOIN report_jobs j ON j.id = r.report_job_id
       WHERE r.schedule_id = ?
       ORDER BY r.id DESC
       LIMIT 30`
    )
    .all(id);
  res.json({ scheduleId: id, scheduleName: schedule.name, runs });
});

apiRouter.post(
  '/reports/schedules/run-due',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator'),
  asyncHandler(async (_req, res) => {
    const summary = await processDueReportSchedules();
    res.json({
      ...summary,
      schedulerStatus: getReportDeliveryStatus(),
    });
  })
);

apiRouter.get('/reports/:id/download', requireAuth, (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid report job ID' });
    return;
  }
  const job = db.prepare('SELECT file_name, filters_json FROM report_jobs WHERE id = ?').get(id) as
    | { file_name: string; filters_json: string }
    | undefined;
  if (!job?.file_name) {
    res.status(404).json({ error: 'Report artifact not found' });
    return;
  }
  const deptScope = getDepartmentScope(req.user);
  if (deptScope.scoped) {
    let jobDeptId: number | null = null;
    let jobUnassigned = false;
    try {
      const parsedFilters = JSON.parse(job.filters_json) as { departmentId?: number; departmentUnassigned?: boolean };
      jobDeptId = typeof parsedFilters.departmentId === 'number' ? parsedFilters.departmentId : null;
      jobUnassigned = Boolean(parsedFilters.departmentUnassigned);
    } catch {
      jobDeptId = null;
    }
    if (!deptScope.departmentId || jobUnassigned || jobDeptId !== deptScope.departmentId) {
      res.status(403).json({ error: 'Insufficient permissions for this report artifact.' });
      return;
    }
  }
  const cleanName = path.basename(job.file_name);
  const safePath = resolveExistingContainedFile(REPORTS_DIR, cleanName);
  if (!safePath) {
    res.status(404).json({ error: 'Report file missing' });
    return;
  }
  res.download(safePath, cleanName);
});

// Alerts
apiRouter.get('/alerts/open-count', requireAuth, (req, res) => {
  const rawSiteId = req.query.siteId;
  const siteId =
    typeof rawSiteId === 'string' && rawSiteId !== '' && rawSiteId !== 'all' ? parsePositiveInt(rawSiteId) : null;
  if (typeof rawSiteId === 'string' && rawSiteId !== '' && rawSiteId !== 'all' && !siteId) {
    res.status(400).json({ error: 'Invalid siteId query parameter' });
    return;
  }
  const deptScope = getDepartmentScope(req.user);
  const where: string[] = ['ae.acknowledged = 0'];
  const params: unknown[] = [];
  if (siteId) {
    where.push('COALESCE(lc.site_id, p.site_id) = ?');
    params.push(siteId);
  }
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      where.push('lc.department_id = ?');
      params.push(deptScope.departmentId);
    } else {
      where.push('1 = 0');
    }
  }
  const openAlerts = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM alert_events ae
         LEFT JOIN logical_calls lc ON lc.id = ae.logical_call_id
         LEFT JOIN pbx_systems p ON p.id = ae.pbx_id
         WHERE ${where.join(' AND ')}`
      )
      .get(...params) as { cnt: number }
  ).cnt;
  res.json({ openAlerts });
});

apiRouter.get('/alerts', requireAuth, (req, res) => {
  const rawSiteId = req.query.siteId;
  const siteId =
    typeof rawSiteId === 'string' && rawSiteId !== '' && rawSiteId !== 'all' ? parsePositiveInt(rawSiteId) : null;
  if (typeof rawSiteId === 'string' && rawSiteId !== '' && rawSiteId !== 'all' && !siteId) {
    res.status(400).json({ error: 'Invalid siteId query parameter' });
    return;
  }

  const deptScope = getDepartmentScope(req.user);
  const scopeConds: string[] = [];
  const scopeParams: unknown[] = [];
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      scopeConds.push('lc.department_id = ?');
      scopeParams.push(deptScope.departmentId);
    } else {
      scopeConds.push('1 = 0');
    }
  }
  if (siteId) {
    scopeConds.push('lc.site_id = ?');
    scopeParams.push(siteId);
  }
  const scopeWhere = scopeConds.length > 0 ? scopeConds.join(' AND ') : '1 = 1';

  const rawRules = db.prepare('SELECT * FROM alert_rules ORDER BY id ASC').all() as Array<{
    id: number;
    name: string;
    rule_type: string;
    threshold_value: number;
    severity: string;
    enabled: number;
    description: string;
  }>;

  const deptSpendConditions: string[] = [];
  const deptSpendJoinConds: string[] = ['lc.department_id = d.id'];
  const deptSpendParams: unknown[] = [];
  if (siteId) {
    deptSpendJoinConds.push('lc.site_id = ?');
    deptSpendParams.push(siteId);
  }
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      deptSpendConditions.push('d.id = ?');
      deptSpendParams.push(deptScope.departmentId);
    } else {
      deptSpendConditions.push('1 = 0');
    }
  }
  if (siteId) {
    deptSpendConditions.push('d.site_id = ?');
    deptSpendParams.push(siteId);
  }
  const deptSpendWhere = deptSpendConditions.length > 0 ? `WHERE ${deptSpendConditions.join(' AND ')}` : '';
  const departmentSpend = db
    .prepare(
      `SELECT d.id as departmentId,
              d.name as departmentName,
              d.division,
              COUNT(lc.id) as callCount,
              COALESCE(SUM(lc.base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as subscriberChargeCentavos
       FROM departments d
       LEFT JOIN logical_calls lc ON ${deptSpendJoinConds.join(' AND ')}
       ${deptSpendWhere}
       GROUP BY d.id
       ORDER BY subscriberChargeCentavos DESC, d.name ASC`
    )
    .all(...deptSpendParams) as Array<{
    departmentId: number;
    departmentName: string;
    division: string;
    callCount: number;
    baseCostCentavos: number;
    subscriberChargeCentavos: number;
  }>;

  const rules = rawRules.map((rule) => {
    let matchingCount = 0;
    let sampleTarget: string | null = null;
    if (rule.rule_type === 'high_cost_centavos') {
      matchingCount = (
        db
          .prepare(`SELECT COUNT(*) as c FROM logical_calls lc WHERE ${scopeWhere} AND lc.subscriber_charge_centavos >= ?`)
          .get(...scopeParams, rule.threshold_value) as { c: number }
      ).c;
    } else if (rule.rule_type === 'long_duration_sec') {
      matchingCount = (
        db
          .prepare(`SELECT COUNT(*) as c FROM logical_calls lc WHERE ${scopeWhere} AND lc.total_duration_sec >= ?`)
          .get(...scopeParams, rule.threshold_value) as { c: number }
      ).c;
    } else if (rule.rule_type === 'idd_call') {
      matchingCount = (
        db
          .prepare(`SELECT COUNT(*) as c FROM logical_calls lc WHERE ${scopeWhere} AND lc.destination_type = 'IDD'`)
          .get(...scopeParams) as { c: number }
      ).c;
    } else if (rule.rule_type === 'unrated_call') {
      matchingCount = (
        db
          .prepare(`SELECT COUNT(*) as c FROM logical_calls lc WHERE ${scopeWhere} AND lc.billing_status = 'UNRATED'`)
          .get(...scopeParams) as { c: number }
      ).c;
    } else if (rule.rule_type === 'after_hours') {
      matchingCount = (
        db
          .prepare(
            `SELECT COUNT(*) as c FROM logical_calls lc
             WHERE ${scopeWhere}
               AND lc.direction = 'OUTBOUND'
               AND is_after_hours_tz(lc.started_at, COALESCE((SELECT COALESCE(NULLIF(TRIM(p_tz.timezone), ''), NULLIF(TRIM(s_tz.timezone), ''), NULLIF(TRIM(e_tz.timezone), ''), 'Asia/Manila') FROM pbx_systems p_tz LEFT JOIN sites s_tz ON s_tz.id = p_tz.site_id LEFT JOIN enterprises e_tz ON e_tz.id = s_tz.enterprise_id WHERE p_tz.id = lc.pbx_id), 'Asia/Manila')) = 1`
          )
          .get(...scopeParams) as { c: number }
      ).c;
    } else if (rule.rule_type === 'repeated_destination') {
      const minRep = Math.max(2, rule.threshold_value);
      const repRows = db
        .prepare(
          `SELECT COALESCE(NULLIF(TRIM(lc.normalized_number), ''), NULLIF(TRIM(lc.dialed_digits), ''), lc.called_party) as target,
                  COUNT(*) as cnt
           FROM logical_calls lc
           WHERE ${scopeWhere}
             AND lc.direction = 'OUTBOUND'
           GROUP BY target
           HAVING cnt >= ?
           ORDER BY cnt DESC`
        )
        .all(...scopeParams, minRep) as Array<{ target: string; cnt: number }>;
      matchingCount = repRows.length;
      sampleTarget = repRows[0]?.target ?? null;
    } else if (rule.rule_type === 'dept_spend_limit') {
      matchingCount = departmentSpend.filter((d) => d.subscriberChargeCentavos >= rule.threshold_value).length;
    }
    return { ...rule, matchingCount, sampleTarget };
  });

  const eventConds: string[] = [];
  const eventParams: unknown[] = [];
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      eventConds.push('lc.department_id = ?');
      eventParams.push(deptScope.departmentId);
    } else {
      eventConds.push('1 = 0');
    }
  }
  if (siteId) {
    eventConds.push('COALESCE(lc.site_id, p.site_id) = ?');
    eventParams.push(siteId);
  }
  const eventWhere = eventConds.length > 0 ? `WHERE ${eventConds.join(' AND ')}` : '';
  const joinType = deptScope.scoped ? 'JOIN logical_calls lc ON lc.id = ae.logical_call_id' : 'LEFT JOIN logical_calls lc ON lc.id = ae.logical_call_id';

  const events = db
    .prepare(
      `SELECT ae.*, p.name as pbx_name
       FROM alert_events ae
       LEFT JOIN pbx_systems p ON p.id = ae.pbx_id
       ${joinType}
       ${eventWhere}
       ORDER BY ae.acknowledged ASC, ae.id DESC LIMIT 100`
    )
    .all(...eventParams);

  res.json({ rules, events, departmentSpend });
});

apiRouter.put(
  '/alerts/rules/:id',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator'),
  (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid alert rule ID' });
      return;
    }
    const existing = db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id) as
      | { id: number; name: string; threshold_value: number; enabled: number }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Alert rule not found' });
      return;
    }
    const schema = z.object({
      enabled: z.boolean().optional(),
      thresholdValue: z.number().int().min(0, 'Threshold value cannot be negative.').max(100000000, 'Threshold value exceeds the allowed maximum.').optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid alert rule update payload', issues: parsed.error.issues });
      return;
    }
    const nextEnabled = parsed.data.enabled !== undefined ? (parsed.data.enabled ? 1 : 0) : existing.enabled;
    const nextThreshold = parsed.data.thresholdValue !== undefined ? parsed.data.thresholdValue : existing.threshold_value;
    db.prepare('UPDATE alert_rules SET enabled = ?, threshold_value = ? WHERE id = ?').run(nextEnabled, nextThreshold, id);
    logAudit(
      req.user!.username,
      'UPDATE_ALERT_RULE',
      'alert_rules',
      id,
      `${existing.name}: enabled=${Boolean(nextEnabled)}, threshold=${nextThreshold}`
    );
    res.json({ ok: true, enabled: Boolean(nextEnabled), thresholdValue: nextThreshold });
  }
);

apiRouter.post(
  '/alerts/acknowledge-all',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Department Manager', 'Supervisor'),
  (req, res) => {
    const rawSiteId = req.body?.siteId;
    const siteId = rawSiteId !== undefined && rawSiteId !== null && rawSiteId !== '' && rawSiteId !== 'all'
      ? parsePositiveInt(rawSiteId)
      : null;
    if (rawSiteId !== undefined && rawSiteId !== null && rawSiteId !== '' && rawSiteId !== 'all' && !siteId) {
      res.status(400).json({ error: 'Invalid siteId filter.' });
      return;
    }

    const deptScope = getDepartmentScope(req.user);
    if (deptScope.scoped && !deptScope.departmentId) {
      res.json({ ok: true, updated: 0 });
      return;
    }

    const conds: string[] = ['acknowledged = 0'];
    const params: unknown[] = [req.user!.username];
    if (deptScope.scoped && deptScope.departmentId) {
      conds.push('logical_call_id IN (SELECT id FROM logical_calls WHERE department_id = ?)');
      params.push(deptScope.departmentId);
    }
    if (siteId) {
      conds.push(
        'COALESCE((SELECT lc.site_id FROM logical_calls lc WHERE lc.id = alert_events.logical_call_id), (SELECT p.site_id FROM pbx_systems p WHERE p.id = alert_events.pbx_id)) = ?'
      );
      params.push(siteId);
    }

    const info = db
      .prepare(
        `UPDATE alert_events
         SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = datetime('now')
         WHERE ${conds.join(' AND ')}`
      )
      .run(...params);

    logAudit(req.user!.username, 'ACK_ALL_ALERTS', 'alert_events', null, `Acknowledged ${info.changes} alert(s)`);
    res.json({ ok: true, updated: info.changes });
  }
);

apiRouter.post(
  '/alerts/:id/acknowledge',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Department Manager', 'Supervisor'),
  (req, res) => {
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid alert ID' });
      return;
    }
    const alertRow = db
      .prepare(
        `SELECT ae.id, lc.department_id
         FROM alert_events ae
         LEFT JOIN logical_calls lc ON lc.id = ae.logical_call_id
         WHERE ae.id = ?`
      )
      .get(id) as { id: number; department_id: number | null } | undefined;
    if (!alertRow) {
      res.status(404).json({ error: 'Alert event not found' });
      return;
    }
    const deptScope = getDepartmentScope(req.user);
    if (deptScope.scoped && (!deptScope.departmentId || alertRow.department_id !== deptScope.departmentId)) {
      res.status(403).json({ error: 'Insufficient permissions for this alert event.' });
      return;
    }
    db.prepare("UPDATE alert_events SET acknowledged = 1, acknowledged_by = ?, acknowledged_at = datetime('now') WHERE id = ?").run(
      req.user!.username,
      id
    );
    logAudit(req.user!.username, 'ACK_ALERT', 'alert_events', id, 'Alert acknowledged');
    res.json({ ok: true });
  }
);

// Outbound Notification Delivery (SMTP Email & Webhooks)
apiRouter.get(
  '/notifications/settings',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Auditor'),
  (_req, res) => {
    const settings = getPublicNotificationSettings();
    const summary = getDeliverySummaryCounts();
    res.json({ settings, summary, schedulerStatus: getReportDeliveryStatus() });
  }
);

apiRouter.put(
  '/notifications/settings',
  requireAuth,
  requireRole('System Administrator'),
  (req, res) => {
    const schema = z.object({
      smtpEnabled: z.boolean().optional(),
      smtpHost: z.string().max(255).optional(),
      smtpPort: z.number().int().min(1).max(65535).optional(),
      smtpSecure: z.enum(['starttls', 'tls', 'none']).optional(),
      smtpUsername: z.string().max(255).optional(),
      smtpPassword: z.string().max(500).optional(),
      clearSmtpPassword: z.boolean().optional(),
      smtpFrom: z.string().max(255).optional(),
      smtpRejectUnauthorized: z.boolean().optional(),
      webhookEnabled: z.boolean().optional(),
      webhookFormat: z.enum(['json', 'slack', 'teams']).optional(),
      webhookUrl: z.string().max(1000).optional(),
      webhookSecret: z.string().max(500).optional(),
      clearWebhookSecret: z.boolean().optional(),
      webhookAllowHttp: z.boolean().optional(),
      alertsEmailEnabled: z.boolean().optional(),
      alertsWebhookEnabled: z.boolean().optional(),
      alertsMinSeverity: z.enum(['info', 'warning', 'critical']).optional(),
      alertsRecipients: z.string().max(1000).optional(),
      alertsCooldownSec: z.number().int().min(0).max(86400).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid outbound delivery settings payload.', issues: parsed.error.issues });
      return;
    }
    try {
      const updated = updateNotificationSettings(parsed.data, req.user!.username);
      const summary = getDeliverySummaryCounts();
      logAudit(
        req.user!.username,
        'UPDATE_NOTIFICATION_SETTINGS',
        'notification_settings',
        1,
        `Updated delivery settings: smtp=${updated.smtpEnabled}, webhook=${updated.webhookEnabled} (${updated.webhookFormat}), alertsEmail=${updated.alertsEmailEnabled}, alertsWebhook=${updated.alertsWebhookEnabled}, minSeverity=${updated.alertsMinSeverity}`
      );
      res.json({ settings: updated, summary, schedulerStatus: getReportDeliveryStatus() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to save delivery settings.' });
    }
  }
);

apiRouter.post(
  '/notifications/test',
  requireAuth,
  requireRole('System Administrator'),
  asyncHandler(async (req, res) => {
    const schema = z.object({
      channel: z.enum(['email', 'webhook']),
      toEmail: z.string().max(255).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Specify channel "email" or "webhook".' });
      return;
    }
    try {
      const result = await sendTestNotification({
        channel: parsed.data.channel,
        toEmail: parsed.data.toEmail,
        requestedBy: req.user!.username,
      });
      logAudit(
        req.user!.username,
        'TEST_NOTIFICATION_CHANNEL',
        'notification_deliveries',
        result.deliveryId,
        `Test ${parsed.data.channel}: ${result.ok ? 'sent' : `failed (${result.error ?? 'error'})`}`
      );
      res.status(result.ok ? 200 : 502).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Test delivery failed.' });
    }
  })
);

apiRouter.get(
  '/notifications/deliveries',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator', 'Auditor'),
  (req, res) => {
    const statusFilter = typeof req.query.status === 'string' && req.query.status !== 'all' ? req.query.status : null;
    const channelFilter = typeof req.query.channel === 'string' && req.query.channel !== 'all' ? req.query.channel : null;
    const kindFilter = typeof req.query.eventKind === 'string' && req.query.eventKind !== 'all' ? req.query.eventKind : null;
    const limitRaw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 50;
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 200) : 50;

    const conds: string[] = [];
    const params: unknown[] = [];
    if (statusFilter && ['pending', 'retry_pending', 'sent', 'failed'].includes(statusFilter)) {
      conds.push('status = ?');
      params.push(statusFilter);
    }
    if (channelFilter && ['email', 'webhook'].includes(channelFilter)) {
      conds.push('channel = ?');
      params.push(channelFilter);
    }
    if (kindFilter && ['alert', 'report', 'test'].includes(kindFilter)) {
      conds.push('event_kind = ?');
      params.push(kindFilter);
    }
    const whereSql = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const deliveries = db
      .prepare(
        `SELECT id, event_kind, channel, target, subject, attachment_name, alert_event_id, schedule_id,
                status, attempt_count, next_retry_at, last_error, response_code, created_at, sent_at
         FROM notification_deliveries
         ${whereSql}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params, limit);
    res.json({ deliveries, summary: getDeliverySummaryCounts() });
  }
);

apiRouter.post(
  '/notifications/deliveries/:id/retry',
  requireAuth,
  requireRole('System Administrator', 'Billing Administrator'),
  asyncHandler(async (req, res) => {
    if (isDatabaseRestoreInProgress()) {
      res.status(503).json({ error: 'Database restore in progress. Retry this delivery once restore completes.' });
      return;
    }
    const id = parsePositiveInt(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'Invalid delivery ID.' });
      return;
    }
    const row = db
      .prepare('SELECT id, status, channel, target FROM notification_deliveries WHERE id = ?')
      .get(id) as { id: number; status: string; channel: string; target: string } | undefined;
    if (!row) {
      res.status(404).json({ error: 'Delivery record not found.' });
      return;
    }
    if (row.status === 'sent') {
      res.status(409).json({ error: 'This delivery has already been sent and cannot be retried.' });
      return;
    }
    if (row.status === 'pending') {
      res.status(409).json({ error: 'This delivery is already queued for sending. Please wait and refresh.' });
      return;
    }
    if (isDeliveryInFlight(id)) {
      res.status(409).json({ error: 'This delivery is currently being sent. Please wait a moment and refresh.' });
      return;
    }
    const reset = db
      .prepare(
        "UPDATE notification_deliveries SET status = 'pending', attempt_count = 0, next_retry_at = NULL, last_error = NULL WHERE id = ? AND status IN ('failed', 'retry_pending')"
      )
      .run(id);
    if (reset.changes === 0) {
      res.status(409).json({ error: 'Only failed or retry-pending deliveries can be retried.' });
      return;
    }
    const out = await processNotificationOutbox({ onlyId: id });
    const updated = db
      .prepare(
        `SELECT id, event_kind, channel, target, subject, attachment_name, status, attempt_count, last_error, response_code, created_at, sent_at
         FROM notification_deliveries WHERE id = ?`
      )
      .get(id) as { status?: string } | undefined;
    const sentOk = out.sent > 0 || updated?.status === 'sent';
    logAudit(
      req.user!.username,
      'RETRY_NOTIFICATION_DELIVERY',
      'notification_deliveries',
      id,
      `Retried ${row.channel} delivery to ${row.target} (sent=${sentOk ? 1 : 0}, failed=${out.failed})`
    );
    res.json({ ok: sentOk, result: out, delivery: updated });
  })
);

// Administration, Users, Backups & Deployment Console
apiRouter.get('/admin/overview', requireAuth, requireRole('System Administrator', 'Auditor'), (_req, res) => {
  const users = db
    .prepare(
      'SELECT id, username, full_name, email, role, department_id, active, last_login_at, password_changed_at, created_at FROM users ORDER BY id'
    )
    .all();
  const departments = db.prepare('SELECT id, name, division FROM departments ORDER BY name').all();
  const retentionPolicy = getDataRetentionPolicy();
  const archives = listArchiveFiles();
  const backups = fs.existsSync(BACKUPS_DIR)
    ? fs
        .readdirSync(BACKUPS_DIR)
        .filter((f) => f.endsWith('.db') || f.endsWith('.sqlite') || f.endsWith('.sqlite3') || f.endsWith('.tar.gz'))
        .map((f) => {
          const st = fs.lstatSync(path.join(BACKUPS_DIR, f), { throwIfNoEntry: false });
          return st && !st.isSymbolicLink() && st.isFile()
            ? {
                fileName: f,
                sizeBytes: st.size,
                createdAt: st.mtime.toISOString(),
                contents: f.includes('pre-restore')
                  ? 'Pre-restore database checkpoint'
                  : 'Database snapshot',
                status: st.size > 0 ? 'OK' : 'WARN',
              }
            : null;
        })
        .filter(
          (
            item
          ): item is { fileName: string; sizeBytes: number; createdAt: string; contents: string; status: string } =>
            item !== null
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];

  const spoolSizeBytes = fs.existsSync(SPOOL_DIR)
    ? fs.readdirSync(SPOOL_DIR).reduce((acc, f) => {
        const st = fs.lstatSync(path.join(SPOOL_DIR, f), { throwIfNoEntry: false });
        return st && !st.isSymbolicLink() && st.isFile() ? acc + st.size : acc;
      }, 0)
    : 0;

  const pbxStats = db
    .prepare(
      `SELECT COUNT(*) as total,
              COALESCE(SUM(CASE WHEN collection_enabled = 1 THEN 1 ELSE 0 END), 0) as enabled,
              COALESCE(SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END), 0) as connected
       FROM pbx_systems`
    )
    .get() as { total: number; enabled: number; connected: number };
  const parseStats = db
    .prepare(
      `SELECT COUNT(*) as rawCount,
              (SELECT COUNT(*) FROM smdr_parse_errors WHERE resolved = 0) as unresolvedErrors
       FROM raw_smdr_records`
    )
    .get() as { rawCount: number; unresolvedErrors: number };
  const schedStats = db
    .prepare('SELECT COUNT(*) as total, COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) as active FROM report_schedules')
    .get() as { total: number; active: number };
  const simStatus = getSimulatorStatus();
  const dbSizeBytes = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0;
  const uptimeSec = Math.floor(process.uptime());
  const uptimeH = Math.floor(uptimeSec / 3600);
  const uptimeM = Math.floor((uptimeSec % 3600) / 60);
  const uptimeLabel = uptimeH > 0 ? `${uptimeH} h ${uptimeM} m` : `${uptimeM} m ${uptimeSec % 60} s`;

  const services = [
    {
      unit: 'smdr-insight-collector',
      fn: 'Persistent PBX TCP connections',
      state: pbxStats.connected > 0 ? 'active' : pbxStats.enabled > 0 ? 'reconnecting' : 'standby',
      detail: `${pbxStats.connected ?? 0}/${pbxStats.enabled ?? 0} connected (${pbxStats.total ?? 0} controllers)`,
    },
    {
      unit: 'smdr-insight-worker',
      fn: 'Parsing, correlation and rating',
      state: 'active',
      detail: `${parseStats.rawCount.toLocaleString()} captured · ${parseStats.unresolvedErrors} quarantine`,
    },
    {
      unit: 'smdr-insight-api',
      fn: 'Backend API and web console',
      state: 'active',
      detail: `uptime ${uptimeLabel}`,
    },
    {
      unit: 'smdr-insight-scheduler',
      fn: 'Scheduled reports and background jobs',
      state: 'active',
      detail: `${schedStats.active ?? 0} active schedule(s)`,
    },
    {
      unit: 'smdr-insight-backup',
      fn: 'Database snapshots and recovery',
      state: 'active',
      detail: `${backups.length} snapshot(s) · ${(dbSizeBytes / 1024).toFixed(0)} KiB DB`,
    },
    {
      unit: 'sqlite-wal',
      fn: 'Transactional database engine',
      state: 'active',
      detail: `WAL verified · ${(dbSizeBytes / 1024).toFixed(1)} KiB`,
    },
    {
      unit: 'smdr-disk-spool',
      fn: 'Durable raw capture spool buffer',
      state: simStatus.listening ? 'active' : 'standby',
      detail: `${(spoolSizeBytes / 1024).toFixed(1)} KiB · TCP sim ${simStatus.listening ? `:${simStatus.port}` : 'off'}`,
    },
  ];

  res.json({
    users,
    departments,
    backups,
    archives,
    retentionPolicy,
    spoolSizeBytes,
    services,
    uiTheme: getUiThemeSettings(),
  });
});

apiRouter.post('/admin/users', requireAuth, requireRole('Super Administrator'), (req, res) => {
  const schema = z.object({
    username: z.string().trim().min(3, 'Username must be at least 3 characters.').max(40, 'Username must be 40 characters or fewer.'),
    fullName: z.string().trim().min(2, 'Full name must be at least 2 characters.').max(80, 'Full name must be 80 characters or fewer.'),
    email: z.string().trim().email('Please enter a valid email address.'),
    role: z.enum([
      'Super Administrator',
      'System Administrator',
      'Billing Administrator',
      'Department Manager',
      'Supervisor',
      'Auditor',
      'Report Viewer',
      'Employee',
    ]),
    departmentId: z.number().int().positive().nullable().optional(),
    password: z.string().min(8, 'Password must be at least 8 characters.').max(128, 'Password must be 128 characters or fewer.'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid user details' });
    return;
  }
  const d = parsed.data;
  if (db.prepare('SELECT id FROM users WHERE LOWER(TRIM(username)) = LOWER(TRIM(?))').get(d.username)) {
    res.status(409).json({ error: `Username "${d.username}" already exists.` });
    return;
  }
  if ((d.role === 'Department Manager' || d.role === 'Supervisor' || d.role === 'Employee') && !d.departmentId) {
    res.status(400).json({ error: `Please assign a department for ${d.role} accounts.` });
    return;
  }
  if (d.departmentId !== undefined && d.departmentId !== null) {
    if (!db.prepare('SELECT id FROM departments WHERE id = ?').get(d.departmentId)) {
      res.status(404).json({ error: 'Selected department not found.' });
      return;
    }
  }
  const info = db
    .prepare(
      'INSERT INTO users (username, full_name, email, role, department_id, password_hash, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
    )
    .run(d.username, d.fullName, d.email, d.role, d.departmentId ?? null, hashPassword(d.password));
  logAudit(req.user!.username, 'CREATE_USER', 'users', Number(info.lastInsertRowid), `Created ${d.username} with role ${d.role}`);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

apiRouter.patch('/admin/users/:id/toggle', requireAuth, requireRole('Super Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid user ID' });
    return;
  }
  const target = db.prepare('SELECT id, username, role, active FROM users WHERE id = ?').get(id) as
    | { id: number; username: string; role: string; active: number }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'Operator account not found' });
    return;
  }
  if (req.user && req.user.id === target.id) {
    res.status(409).json({ error: 'You cannot deactivate your own active administrator session.' });
    return;
  }
  if (target.role === 'Super Administrator' && target.active === 1) {
    const activeSuperAdmins = (
      db.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'Super Administrator' AND active = 1").get() as {
        c: number;
      }
    ).c;
    if (activeSuperAdmins <= 1) {
      res.status(409).json({ error: 'Cannot deactivate the last active Super Administrator account.' });
      return;
    }
  }
  const nextActive = target.active ? 0 : 1;
  db.prepare('UPDATE users SET active = ?, token_version = token_version + 1 WHERE id = ?').run(nextActive, id);
  logAudit(req.user!.username, 'TOGGLE_USER_ACTIVE', 'users', id, `${target.username} ${nextActive ? 'activated' : 'deactivated'}`);
  res.json({ active: Boolean(nextActive) });
});

apiRouter.post('/admin/users/:id/reset-password', requireAuth, requireRole('Super Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid user ID' });
    return;
  }
  const schema = z.object({
    newPassword: z.string().min(8, 'New password must be at least 8 characters.').max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid reset password payload.' });
    return;
  }

  const target = db
    .prepare('SELECT id, username, full_name, email, role, department_id, token_version FROM users WHERE id = ?')
    .get(id) as
    | {
        id: number;
        username: string;
        full_name: string;
        email: string;
        role: UserRole;
        department_id: number | null;
        token_version: number;
      }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'Operator account not found' });
    return;
  }

  const nextTokenVersion = target.token_version + 1;
  db.prepare(
    "UPDATE users SET password_hash = ?, token_version = ?, password_changed_at = datetime('now') WHERE id = ?"
  ).run(hashPassword(parsed.data.newPassword), nextTokenVersion, id);

  let selfToken: string | undefined;
  if (req.user && req.user.id === target.id) {
    selfToken = signToken({
      id: target.id,
      username: target.username,
      fullName: target.full_name,
      email: target.email,
      role: target.role,
      departmentId: target.department_id,
      tokenVersion: nextTokenVersion,
    });
    setSessionCookie(req, res, selfToken);
  }

  logAudit(
    req.user!.username,
    'RESET_USER_PASSWORD',
    'users',
    id,
    `Reset password and revoked prior sessions for operator ${target.username}`
  );
  res.json({ ok: true, username: target.username, token: selfToken });
});

function buildBackupFileName(prefix = 'smdr-insight-backup'): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${prefix}-${stamp}-${suffix}.db`;
}

apiRouter.post('/admin/backup', requireAuth, requireRole('System Administrator'), asyncHandler(async (req, res) => {
  if (isDatabaseRestoreInProgress()) {
    res.status(409).json({ error: 'A database restore is in progress. Please wait and try again.' });
    return;
  }
  if (isRetentionInProgress()) {
    res.status(409).json({ error: 'A data retention job is currently running. Please wait and try again.' });
    return;
  }
  const fileName = buildBackupFileName();
  const dest = path.resolve(BACKUPS_DIR, fileName);
  if (!dest.startsWith(BACKUPS_DIR + path.sep)) {
    res.status(400).json({ error: 'Invalid backup target' });
    return;
  }
  try {
    await db.backup(dest);
  } catch (err) {
    try {
      fs.rmSync(dest, { force: true });
    } catch {
      // Ignore partial backup cleanup failure
    }
    throw err;
  }
  logAudit(req.user!.username, 'CREATE_BACKUP', 'backup', fileName, 'Database snapshot created');
  res.json({ fileName });
}));

apiRouter.get('/admin/backup/download', requireAuth, requireRole('System Administrator'), asyncHandler(async (req, res) => {
  if (isDatabaseRestoreInProgress()) {
    res.status(409).json({ error: 'A database restore is in progress. Please wait and try again.' });
    return;
  }
  if (isRetentionInProgress()) {
    res.status(409).json({ error: 'A data retention job is currently running. Please wait and try again.' });
    return;
  }
  const fileName = buildBackupFileName();
  const dest = path.resolve(BACKUPS_DIR, fileName);
  if (!dest.startsWith(BACKUPS_DIR + path.sep)) {
    res.status(400).json({ error: 'Invalid backup target' });
    return;
  }
  try {
    await db.backup(dest);
  } catch (err) {
    try {
      fs.rmSync(dest, { force: true });
    } catch {
      // Ignore partial backup cleanup failure
    }
    throw err;
  }
  logAudit(req.user!.username, 'DOWNLOAD_BACKUP', 'backup', fileName, `Created and downloaded database backup snapshot`);
  res.download(dest, fileName, (err) => {
    if (err && !res.headersSent) {
      res.status(500).json({ error: 'Failed to download database backup snapshot.' });
    }
  });
}));

apiRouter.get('/admin/backups/:fileName', requireAuth, requireRole('System Administrator'), (req, res) => {
  const cleanName = path.basename(String(req.params.fileName));
  if (!cleanName.endsWith('.db')) {
    res.status(400).json({ error: 'Only .db backup files can be downloaded' });
    return;
  }
  const target = resolveExistingContainedFile(BACKUPS_DIR, cleanName);
  if (!target) {
    res.status(404).json({ error: 'Backup not found' });
    return;
  }
  logAudit(req.user!.username, 'DOWNLOAD_BACKUP', 'backup', cleanName, `Downloaded database backup snapshot`);
  res.download(target, cleanName);
});

apiRouter.post(
  '/admin/backups/restore',
  requireAuth,
  requireRole('System Administrator'),
  backupUpload.single('backup'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'Select a SQLite database backup file (.db) to restore.' });
      return;
    }

    const resolvedUpload = resolveUploadedImportFile(req.file.path);
    const originalName = path.basename(req.file.originalname || 'uploaded-backup.db');
    const ext = path.extname(originalName).toLowerCase();

    if (!resolvedUpload) {
      res.status(400).json({ error: 'Invalid upload path' });
      return;
    }

    try {
      if (!['.db', '.sqlite', '.sqlite3'].includes(ext)) {
        res.status(400).json({ error: 'Unsupported file format. Upload a .db or .sqlite database backup.' });
        return;
      }

      if (isDatabaseRestoreInProgress()) {
        res.status(409).json({ error: 'A database restore is already in progress. Please wait and try again.' });
        return;
      }
      if (isRetentionInProgress()) {
        res.status(409).json({ error: 'A data retention job is currently running. Please wait and try again.' });
        return;
      }

      smdrCollector.stopAll();
      try {
        const result = await restoreDatabaseFromBackupFile(resolvedUpload);
        logAudit(
          req.user!.username,
          'RESTORE_BACKUP',
          'backup',
          originalName,
          `Restored database from uploaded backup "${originalName}" (${result.counts.calls} calls, ${result.counts.pbxSystems} PBX systems). Pre-restore checkpoint: ${result.preRestoreFileName}`
        );
        res.json({
          ok: true,
          restoredFrom: originalName,
          preRestoreFileName: result.preRestoreFileName,
          counts: result.counts,
        });
      } catch (err) {
        if (err instanceof BackupRestoreInProgressError) {
          res.status(409).json({ error: err.message });
          return;
        }
        const msg = err instanceof Error ? err.message : 'Unable to restore uploaded database backup.';
        const isValidationErr =
          msg.includes('not a valid SQLite') ||
          msg.includes('integrity verification failed') ||
          msg.includes('missing required SMDR Insight tables');
        if (!isValidationErr) {
          console.error('[Backup Restore] Unexpected error:', err);
        }
        res
          .status(isValidationErr ? 400 : 500)
          .json({ error: isValidationErr ? msg : 'Unable to restore uploaded database backup.' });
      } finally {
        if (!isDatabaseRestoreInProgress()) {
          smdrCollector.startAll();
        }
      }
    } finally {
      if (fs.existsSync(resolvedUpload)) {
        try {
          fs.unlinkSync(resolvedUpload);
        } catch {
          // Ignore temporary upload cleanup errors
        }
      }
    }
  })
);

apiRouter.get('/admin/doctor', requireAuth, requireRole('System Administrator', 'Auditor'), (_req, res) => {
  const checks: Array<{ name: string; status: 'pass' | 'warn' | 'fail'; detail: string }> = [];

  try {
    const integrity = db.pragma('quick_check', { simple: true });
    const journalMode = db.pragma('journal_mode', { simple: true });
    const dbSize = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0;
    checks.push({
      name: 'SQLite Database Integrity',
      status: integrity === 'ok' ? 'pass' : 'fail',
      detail: `quick_check=${String(integrity)}, journal=${String(journalMode)}, size=${Math.round(dbSize / 1024)} KB`,
    });
  } catch (err) {
    checks.push({
      name: 'SQLite Database Integrity',
      status: 'fail',
      detail: err instanceof Error ? err.message : 'Unable to run SQLite quick_check',
    });
  }

  for (const [label, dir] of [
    ['Disk Spool Directory', SPOOL_DIR],
    ['Backups Directory', BACKUPS_DIR],
    ['Archives Directory', ARCHIVES_DIR],
    ['Reports Export Directory', REPORTS_DIR],
  ] as const) {
    try {
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK);
      checks.push({ name: label, status: 'pass', detail: `Writable: ${dir}` });
    } catch {
      checks.push({ name: label, status: 'fail', detail: `Not writable: ${dir}` });
    }
  }

  const retentionPolicy = getDataRetentionPolicy();
  checks.push({
    name: 'Data Retention & Archival',
    status: retentionPolicy.enabled ? 'pass' : 'warn',
    detail: retentionPolicy.enabled
      ? `Enabled · Raw ${retentionPolicy.rawRecordsDays || '∞'}d · Calls ${retentionPolicy.callRecordsDays || '∞'}d · Backups max ${retentionPolicy.backupRetentionCount || '∞'}`
      : 'Automatic daily retention disabled (manual archival available)',
  });

  const pbxStats = db
    .prepare(
      `SELECT COUNT(*) as total,
              COALESCE(SUM(CASE WHEN collection_enabled = 1 THEN 1 ELSE 0 END), 0) as enabled,
              COALESCE(SUM(CASE WHEN status = 'connected' THEN 1 ELSE 0 END), 0) as connected
       FROM pbx_systems`
    )
    .get() as { total: number; enabled: number; connected: number };
  checks.push({
    name: 'PBX TCP Collectors',
    status: pbxStats.total === 0 ? 'warn' : pbxStats.connected > 0 ? 'pass' : 'warn',
    detail: `${pbxStats.connected}/${pbxStats.enabled} enabled controller(s) connected (${pbxStats.total} configured)`,
  });

  const qCount = (db.prepare('SELECT COUNT(*) as c FROM smdr_parse_errors WHERE resolved = 0').get() as { c: number }).c;
  checks.push({
    name: 'SMDR Quarantine Queue',
    status: qCount === 0 ? 'pass' : 'warn',
    detail: qCount === 0 ? '0 unresolved parse errors' : `${qCount} unresolved SMDR parse error(s) queued`,
  });

  const openPeriods = (db.prepare("SELECT COUNT(*) as c FROM billing_periods WHERE status = 'open'").get() as { c: number }).c;
  const activePlans = (db.prepare('SELECT COUNT(*) as c FROM rate_versions WHERE is_active = 1').get() as { c: number }).c;
  checks.push({
    name: 'Tariff & Billing State',
    status: activePlans > 0 && openPeriods > 0 ? 'pass' : 'warn',
    detail: `${activePlans} active rate version(s), ${openPeriods} open billing period(s)`,
  });

  res.json({ checkedAt: new Date().toISOString(), checks });
});

apiRouter.get('/admin/commissioning', requireAuth, requireRole('System Administrator', 'Auditor'), (_req, res) => {
  const row = db.prepare("SELECT value FROM system_settings WHERE key = 'commissioning_state'").get() as { value: string } | undefined;
  let state: { wizard: Record<string, boolean>; acceptance: Record<string, boolean>; updatedAt?: string } = {
    wizard: {},
    acceptance: {},
  };
  if (row?.value) {
    try {
      const parsed = JSON.parse(row.value) as typeof state;
      state = {
        wizard: parsed.wizard ?? {},
        acceptance: parsed.acceptance ?? {},
        updatedAt: parsed.updatedAt,
      };
    } catch {
      // ignore malformed JSON
    }
  }
  res.json(state);
});

apiRouter.put('/admin/commissioning', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    wizard: z.record(z.string(), z.boolean()).optional(),
    acceptance: z.record(z.string(), z.boolean()).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid commissioning checklist payload', issues: parsed.error.issues });
    return;
  }
  const existingRow = db.prepare("SELECT value FROM system_settings WHERE key = 'commissioning_state'").get() as
    | { value: string }
    | undefined;
  let current = { wizard: {} as Record<string, boolean>, acceptance: {} as Record<string, boolean> };
  if (existingRow?.value) {
    try {
      const p = JSON.parse(existingRow.value) as typeof current;
      current = { wizard: p.wizard ?? {}, acceptance: p.acceptance ?? {} };
    } catch {
      // ignore
    }
  }
  const next = {
    wizard: parsed.data.wizard ?? current.wizard,
    acceptance: parsed.data.acceptance ?? current.acceptance,
    updatedAt: new Date().toISOString(),
  };
  db.prepare("INSERT OR REPLACE INTO system_settings (key, value) VALUES ('commissioning_state', ?)").run(JSON.stringify(next));
  logAudit(req.user!.username, 'UPDATE_COMMISSIONING', 'system_settings', 'commissioning_state', 'Updated commissioning and acceptance checklist');
  res.json(next);
});

const retentionPolicySchema = z.object({
  enabled: z.boolean().optional(),
  rawRecordsDays: z.number().int().min(0).max(3650).optional(),
  callRecordsDays: z.number().int().min(0).max(3650).optional(),
  eventsAndAlertsDays: z.number().int().min(0).max(3650).optional(),
  auditLogsDays: z.number().int().min(0).max(3650).optional(),
  backupRetentionCount: z.number().int().min(0).max(365).optional(),
  archiveBeforePurge: z.boolean().optional(),
});

apiRouter.get('/admin/retention', requireAuth, requireRole('System Administrator', 'Auditor'), (_req, res) => {
  res.json({
    policy: getDataRetentionPolicy(),
    archives: listArchiveFiles(),
    preview: previewDataRetention(),
  });
});

apiRouter.put('/admin/retention', requireAuth, requireRole('System Administrator'), (req, res) => {
  const parsed = retentionPolicySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid retention policy configuration', issues: parsed.error.issues });
    return;
  }
  const policy = saveDataRetentionPolicy(parsed.data);
  logAudit(
    req.user!.username,
    'UPDATE_DATA_RETENTION',
    'system_settings',
    'data_retention_policy',
    `Enabled=${policy.enabled}, Raw=${policy.rawRecordsDays}d, Calls=${policy.callRecordsDays}d, Events=${policy.eventsAndAlertsDays}d, Audit=${policy.auditLogsDays}d, Backups=${policy.backupRetentionCount}, ArchiveBeforePurge=${policy.archiveBeforePurge}`
  );
  res.json({
    policy,
    preview: previewDataRetention(),
  });
});

apiRouter.post('/admin/retention/preview', requireAuth, requireRole('System Administrator', 'Auditor'), (req, res) => {
  const parsed = retentionPolicySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid retention preview configuration', issues: parsed.error.issues });
    return;
  }
  res.json(previewDataRetention(parsed.data));
});

apiRouter.post('/admin/retention/run', requireAuth, requireRole('System Administrator'), (req, res) => {
  const parsed = retentionPolicySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid retention run configuration', issues: parsed.error.issues });
    return;
  }
  if (isDatabaseRestoreInProgress()) {
    res.status(409).json({ error: 'A database restore is in progress. Please wait before running data retention.' });
    return;
  }
  try {
    const result = runDataRetention({
      triggeredBy: req.user!.username,
      policyOverride: Object.keys(parsed.data).length > 0 ? parsed.data : undefined,
    });
    res.json({
      result,
      policy: getDataRetentionPolicy(),
      archives: listArchiveFiles(),
      preview: previewDataRetention(),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Data retention job failed.';
    const isConflict =
      msg.includes('already running') ||
      msg.includes('eligibility changed') ||
      msg.includes('restore is in progress');
    const isSafeClientErr = isConflict || msg.includes('Archive verification failed');
    if (!isSafeClientErr) {
      console.error('[Retention] Manual run failed:', err);
    }
    res
      .status(isConflict ? 409 : 500)
      .json({ error: isSafeClientErr ? msg : 'Data retention job failed.' });
  }
});

apiRouter.get('/admin/archives/:fileName', requireAuth, requireRole('System Administrator'), (req, res) => {
  const cleanName = path.basename(String(req.params.fileName));
  if (!cleanName || (!cleanName.endsWith('.json.gz') && !cleanName.endsWith('.json'))) {
    res.status(400).json({ error: 'Invalid archive filename' });
    return;
  }
  const target = resolveExistingContainedFile(ARCHIVES_DIR, cleanName);
  if (!target) {
    res.status(404).json({ error: 'Archive file not found' });
    return;
  }
  logAudit(req.user!.username, 'DOWNLOAD_ARCHIVE', 'backup', cleanName, 'Downloaded archived SMDR data bundle');
  res.download(target, cleanName);
});

const AUDIT_CATEGORY_FILTERS: Record<string, string> = {
  users: "al.entity_type IN ('users', 'user')",
  tariffs: "al.entity_type IN ('tariff_plans', 'digit_patterns', 'rate_versions')",
  accounting: "al.entity_type IN ('billing_periods', 'billing_adjustments', 'logical_calls', 'carrier_reconciliation_batches')",
  pbx: "al.entity_type IN ('pbx_system', 'smdr_parse_errors', 'simulator', 'raw_smdr_records')",
  organization:
    "al.entity_type IN ('enterprises', 'sites', 'trunk_groups', 'trunks', 'account_codes', 'area_codes', 'employees', 'departments', 'cost_centers', 'extensions')",
  reports: "al.entity_type IN ('report_jobs', 'report_schedules')",
  alerts: "al.entity_type IN ('alert_rules', 'alert_events', 'notification_settings', 'notification_deliveries')",
  system: "al.entity_type IN ('system_settings', 'backup', 'audit_logs')",
  auth: "(al.entity_type = 'session' OR al.action IN ('LOGIN', 'LOGOUT', 'ADMIN_BOOTSTRAP'))",
};

function parseAuditQueryFilters(req: Request, res: Response): {
  contextWhereSql: string;
  contextParams: unknown[];
  whereSql: string;
  params: unknown[];
  scope: 'all' | 'others' | 'mine';
  excludeLogins: boolean;
  category: string;
  usernameFilter: string;
} | null {
  const rawScope = typeof req.query.scope === 'string' && req.query.scope !== '' ? req.query.scope : 'all';
  if (rawScope !== 'all' && rawScope !== 'others' && rawScope !== 'mine') {
    res.status(400).json({ error: 'Invalid scope query parameter (expected all, others, or mine)' });
    return null;
  }
  const scope = rawScope as 'all' | 'others' | 'mine';

  const rawCategory =
    typeof req.query.category === 'string' && req.query.category !== '' ? req.query.category.trim().toLowerCase() : 'all';
  if (rawCategory !== 'all' && !AUDIT_CATEGORY_FILTERS[rawCategory]) {
    res.status(400).json({ error: 'Invalid category query parameter' });
    return null;
  }

  const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : '';
  if (startDate !== '' && !isValidIsoDate(startDate)) {
    res.status(400).json({ error: 'Invalid startDate query parameter (expected YYYY-MM-DD)' });
    return null;
  }
  const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : '';
  if (endDate !== '' && !isValidIsoDate(endDate)) {
    res.status(400).json({ error: 'Invalid endDate query parameter (expected YYYY-MM-DD)' });
    return null;
  }
  if (startDate !== '' && endDate !== '' && startDate > endDate) {
    res.status(400).json({ error: 'startDate cannot be after endDate' });
    return null;
  }

  const contextWhere: string[] = ['1=1'];
  const contextParams: unknown[] = [];
  if (startDate !== '') {
    contextWhere.push('substr(al.created_at, 1, 10) >= ?');
    contextParams.push(startDate);
  }
  if (endDate !== '') {
    contextWhere.push('substr(al.created_at, 1, 10) <= ?');
    contextParams.push(endDate);
  }
  if (rawCategory !== 'all') {
    contextWhere.push(AUDIT_CATEGORY_FILTERS[rawCategory]);
  }
  if (typeof req.query.search === 'string' && req.query.search.trim() !== '') {
    const escapedSearch = req.query.search.trim().replace(/[\\%_]/g, '\\$&');
    const term = `%${escapedSearch}%`;
    contextWhere.push(
      "(al.username LIKE ? ESCAPE '\\' OR COALESCE(u.full_name, '') LIKE ? ESCAPE '\\' OR al.action LIKE ? ESCAPE '\\' OR al.entity_type LIKE ? ESCAPE '\\' OR COALESCE(al.entity_id, '') LIKE ? ESCAPE '\\' OR al.details LIKE ? ESCAPE '\\')"
    );
    contextParams.push(term, term, term, term, term, term);
  }

  const where = [...contextWhere];
  const params = [...contextParams];
  const currentUsername = req.user!.username;

  if (scope === 'others') {
    where.push('LOWER(TRIM(al.username)) != LOWER(TRIM(?))');
    params.push(currentUsername);
  } else if (scope === 'mine') {
    where.push('LOWER(TRIM(al.username)) = LOWER(TRIM(?))');
    params.push(currentUsername);
  }

  const usernameFilter = typeof req.query.username === 'string' ? req.query.username.trim() : '';
  if (usernameFilter !== '' && usernameFilter.toLowerCase() !== 'all') {
    where.push('LOWER(TRIM(al.username)) = LOWER(TRIM(?))');
    params.push(usernameFilter);
  }

  const excludeLogins = req.query.excludeLogins === '1' || req.query.excludeLogins === 'true';
  if (excludeLogins) {
    where.push("al.action != 'LOGIN'");
  }

  return {
    contextWhereSql: contextWhere.join(' AND '),
    contextParams,
    whereSql: where.join(' AND '),
    params,
    scope,
    excludeLogins,
    category: rawCategory,
    usernameFilter,
  };
}

apiRouter.get('/audit-logs', requireAuth, requireRole('System Administrator', 'Auditor'), (req, res) => {
  let page = 1;
  if (req.query.page !== undefined && req.query.page !== '') {
    const parsedPage = parsePositiveInt(req.query.page);
    if (!parsedPage) {
      res.status(400).json({ error: 'Invalid page query parameter' });
      return;
    }
    page = Math.min(100_000, parsedPage);
  }
  let limit = 30;
  if (req.query.limit !== undefined && req.query.limit !== '') {
    const parsedLimit = parsePositiveInt(req.query.limit);
    if (!parsedLimit) {
      res.status(400).json({ error: 'Invalid limit query parameter' });
      return;
    }
    limit = Math.min(100, Math.max(10, parsedLimit));
  }
  const offset = (page - 1) * limit;

  const filters = parseAuditQueryFilters(req, res);
  if (!filters) return;

  const currentUsername = req.user!.username;
  const currentUserNorm = currentUsername.trim().toLowerCase();

  const summaryRow = db
    .prepare(
      `SELECT COUNT(*) as totalEvents,
              COALESCE(SUM(CASE WHEN LOWER(TRIM(al.username)) != LOWER(TRIM(?)) THEN 1 ELSE 0 END), 0) as otherUsersEvents,
              COALESCE(SUM(CASE WHEN al.action != 'LOGIN' THEN 1 ELSE 0 END), 0) as changeEvents,
              COALESCE(SUM(CASE WHEN LOWER(TRIM(al.username)) != LOWER(TRIM(?)) AND al.action != 'LOGIN' THEN 1 ELSE 0 END), 0) as otherUsersChangeEvents,
              COUNT(DISTINCT LOWER(TRIM(al.username))) as distinctActors
       FROM audit_logs al
       LEFT JOIN users u ON LOWER(TRIM(u.username)) = LOWER(TRIM(al.username))
       WHERE ${filters.contextWhereSql}`
    )
    .get(currentUsername, currentUsername, ...filters.contextParams) as {
    totalEvents: number;
    otherUsersEvents: number;
    changeEvents: number;
    otherUsersChangeEvents: number;
    distinctActors: number;
  };

  const total = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM audit_logs al
         LEFT JOIN users u ON LOWER(TRIM(u.username)) = LOWER(TRIM(al.username))
         WHERE ${filters.whereSql}`
      )
      .get(...filters.params) as { cnt: number }
  ).cnt;

  const rawItems = db
    .prepare(
      `SELECT al.id, al.username, u.full_name as actor_full_name, u.role as actor_role,
              al.action, al.entity_type, al.entity_id, al.details, al.created_at
       FROM audit_logs al
       LEFT JOIN users u ON LOWER(TRIM(u.username)) = LOWER(TRIM(al.username))
       WHERE ${filters.whereSql}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...filters.params, limit, offset) as Array<{
    id: number;
    username: string;
    actor_full_name: string | null;
    actor_role: UserRole | null;
    action: string;
    entity_type: string;
    entity_id: string | null;
    details: string;
    created_at: string;
  }>;

  const items = rawItems.map((row) => ({
    ...row,
    is_other_user: row.username.trim().toLowerCase() !== currentUserNorm,
  }));

  const rawActors = db
    .prepare(
      `SELECT MIN(TRIM(al.username)) as username,
              MAX(u.full_name) as fullName,
              MAX(u.role) as role,
              COUNT(*) as eventCount
       FROM audit_logs al
       LEFT JOIN users u ON LOWER(TRIM(u.username)) = LOWER(TRIM(al.username))
       GROUP BY LOWER(TRIM(al.username))
       ORDER BY eventCount DESC, username ASC`
    )
    .all() as Array<{
    username: string;
    fullName: string | null;
    role: UserRole | null;
    eventCount: number;
  }>;

  const actors = rawActors.map((a) => ({
    ...a,
    isOtherUser: a.username.trim().toLowerCase() !== currentUserNorm,
  }));

  res.json({
    items,
    total,
    page,
    limit,
    currentUsername,
    summary: {
      totalEvents: Number(summaryRow?.totalEvents ?? 0),
      otherUsersEvents: Number(summaryRow?.otherUsersEvents ?? 0),
      changeEvents: Number(summaryRow?.changeEvents ?? 0),
      otherUsersChangeEvents: Number(summaryRow?.otherUsersChangeEvents ?? 0),
      distinctActors: Number(summaryRow?.distinctActors ?? 0),
    },
    actors,
  });
});

apiRouter.get('/audit-logs/export', requireAuth, requireRole('System Administrator', 'Auditor'), (req, res) => {
  const filters = parseAuditQueryFilters(req, res);
  if (!filters) return;

  const currentUserNorm = req.user!.username.trim().toLowerCase();
  const rows = db
    .prepare(
      `SELECT al.id, al.created_at, al.username, u.full_name as actor_full_name, u.role as actor_role,
              al.action, al.entity_type, al.entity_id, al.details
       FROM audit_logs al
       LEFT JOIN users u ON LOWER(TRIM(u.username)) = LOWER(TRIM(al.username))
       WHERE ${filters.whereSql}
       ORDER BY al.created_at DESC, al.id DESC
       LIMIT 5000`
    )
    .all(...filters.params) as Array<{
    id: number;
    created_at: string;
    username: string;
    actor_full_name: string | null;
    actor_role: string | null;
    action: string;
    entity_type: string;
    entity_id: string | null;
    details: string;
  }>;

  const header = ['Event ID', 'Timestamp (UTC)', 'Username', 'Operator Name', 'Role', 'Other User', 'Action', 'Target Type', 'Target ID', 'Details'];
  const csvLines = [
    header.map(escapeCsvCell).join(','),
    ...rows.map((r) =>
      [
        r.id,
        r.created_at,
        r.username,
        r.actor_full_name || '',
        r.actor_role || '',
        r.username.trim().toLowerCase() !== currentUserNorm ? 'Yes' : 'No',
        r.action,
        r.entity_type,
        r.entity_id || '',
        r.details,
      ]
        .map(escapeCsvCell)
        .join(',')
    ),
  ];

  logAudit(
    req.user!.username,
    'EXPORT_AUDIT_LOGS',
    'audit_logs',
    null,
    `Exported ${rows.length} audit event(s) (scope=${filters.scope}, category=${filters.category}, excludeLogins=${filters.excludeLogins})`
  );

  const stamp = utcIsoToLocalDate(new Date(), getEnterpriseDefaultTimeZone());
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="smdr-audit-logs-${stamp}.csv"`);
  res.send('\uFEFF' + csvLines.join('\n'));
});

