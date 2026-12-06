import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { z } from 'zod';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  envPasscodeConfigured,
  hasAdminUser,
  hashPassword,
  logAudit,
  recordLoginFailure,
  requireAuth,
  requireRole,
  signToken,
  verifyPassword,
  type UserRole,
} from './auth.ts';
import { BACKUPS_DIR, db, DB_PATH, IMPORTS_DIR, REPORTS_DIR, SPOOL_DIR } from './db.ts';
import { buildReportDataset, REPORT_CATALOG, writeReportExportFile } from './reports.ts';
import { classifyPhilippineNumber, type AreaCodeRule } from './smdr/classifier.ts';
import {
  importHistoricalSmdrContent,
  reprocessQuarantinedRecords,
  smdrCollector,
  testTcpConnectivity,
} from './smdr/collector.ts';
import { RECOMMENDED_MIVB_SMDR_OPTIONS, SMDR_PROFILES } from './smdr/profiles.ts';
import { calculateChargeFromRule, rateClassifiedCall, type RatingPatternRule } from './smdr/rating.ts';
import { emitSimulatedBurst, getSimulatorStatus } from './smdr/simulator.ts';
import { getUiThemeSettings, saveUiThemeSettings } from './theme.ts';

const upload = multer({
  dest: IMPORTS_DIR,
  limits: { fileSize: 5 * 1024 * 1024 },
});

const REPORT_ID_SET = new Set(REPORT_CATALOG.map((r) => r.id));
const PROFILE_CODE_SET = new Set(Object.keys(SMDR_PROFILES));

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
  if (user?.role === 'Department Manager' || user?.role === 'Employee') {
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
  // Reject nested quantifiers / catastrophic backtracking constructs like (a+)+ or ([0-9]*)*
  if (/(\+|\*|\{\d+,?\d*\})\s*\)*\s*(\+|\*|\?|\{\d+,?\d*\})/.test(trimmed) || /\([^)]*(\+|\*)[^)]*\)\s*(\+|\*|\{)/.test(trimmed)) {
    return { ok: false, error: 'Digit pattern contains unsafe nested quantifiers.' };
  }
  try {
    new RegExp(trimmed);
    return { ok: true };
  } catch {
    return { ok: false, error: 'Invalid digit pattern syntax. Use "*" or a valid regular expression (e.g. ^09).' };
  }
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
  const enterprise = db.prepare('SELECT name FROM enterprises ORDER BY id LIMIT 1').get() as { name: string } | undefined;
  const primarySite = db.prepare('SELECT name, home_area_code FROM sites ORDER BY id LIMIT 1').get() as
    | { name: string; home_area_code: string }
    | undefined;
  const primaryPbx = db.prepare('SELECT ip_address, smdr_port, home_area_code FROM pbx_systems ORDER BY id LIMIT 1').get() as
    | { ip_address: string; smdr_port: number; home_area_code: string }
    | undefined;
  const areaCodes = db
    .prepare("SELECT area_code, area_name, region, subscriber_length FROM area_codes WHERE status = 'active' ORDER BY area_code")
    .all() as Array<{ area_code: string; area_name: string; region: string; subscriber_length: number }>;

  res.json({
    needsBootstrap: !adminExists && !envConfigured,
    envPasscodeActive: envConfigured,
    enterpriseName: enterprise?.name ?? 'SMDR Insight',
    pbxLocation: primarySite?.name ?? 'Manila HQ',
    pbxHomeAreaCode: primaryPbx?.home_area_code ?? primarySite?.home_area_code ?? '02',
    pbxIpAddress: primaryPbx?.ip_address ?? '127.0.0.1',
    pbxSmdrPort: primaryPbx?.smdr_port ?? 11752,
    areaCodes,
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
    accentHue: z.enum(['teal', 'sky', 'indigo', 'emerald']).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid UI theme settings', issues: parsed.error.issues });
    return;
  }
  const updated = saveUiThemeSettings(parsed.data);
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
    username: z.string().trim().min(3).max(40),
    fullName: z.string().trim().min(2).max(80),
    email: z.string().trim().email(),
    password: z.string().min(8).max(128),
    enterpriseName: z.string().trim().min(2).max(120).optional(),
    pbxLocation: z.string().trim().min(2).max(120).optional(),
    pbxHomeAreaCode: z.string().trim().regex(/^0\d{1,3}$/).optional(),
    pbxName: z.string().trim().min(2).max(80).optional(),
    pbxIpAddress: z.string().trim().min(3).max(120).optional(),
    pbxSmdrPort: z.number().int().min(1).max(65535).optional(),
    clearSampleCalls: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid setup details', issues: parsed.error.issues });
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
        } else if (primaryPbx.name.includes('Simulator') && !isLoopback) {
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
        db.prepare('DELETE FROM pbx_connection_events').run();
        db.prepare("UPDATE pbx_systems SET records_received = 0, error_count = 0, last_record_at = NULL").run();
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
  res.status(201).json({ token, user, enterpriseName: resolvedEnterpriseName });
});

apiRouter.post('/auth/login', (req, res) => {
  const schema = z.object({
    username: z.string().min(1).max(60),
    password: z.string().min(1).max(256),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Username and password are required.' });
    return;
  }

  const { username, password } = parsed.data;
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
  if (envPasscodeConfigured() && username.trim().toLowerCase() === 'admin' && password === process.env.ADMIN_PASSCODE) {
    clearLoginFailures(clientIp, username);
    let adminRow = db
      .prepare("SELECT id, username, full_name, email, role, department_id FROM users WHERE username = 'admin'")
      .get() as
      | { id: number; username: string; full_name: string; email: string; role: UserRole; department_id: number | null }
      | undefined;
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
    logAudit(sessionUser.username, 'LOGIN', 'session', adminRow.id, 'Authenticated via ADMIN_PASSCODE');
    res.json({ token: signToken(sessionUser), user: sessionUser });
    return;
  }

  const row = db
    .prepare('SELECT id, username, full_name, email, role, department_id, password_hash, active FROM users WHERE username = ?')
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

  if (!row || !row.active || !verifyPassword(password, row.password_hash)) {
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
  logAudit(sessionUser.username, 'LOGIN', 'session', row.id, 'User authenticated');
  res.json({ token: signToken(sessionUser), user: sessionUser });
});

apiRouter.get('/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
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
    where.push('started_at >= ?');
    params.push(startDate);
  }
  if (endDate) {
    where.push('started_at <= ?');
    params.push(endDate + 'T23:59:59Z');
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

  const kpis = db
    .prepare(
      `SELECT COUNT(*) as totalCalls,
              SUM(CASE WHEN direction = 'OUTBOUND' THEN 1 ELSE 0 END) as outboundCalls,
              SUM(CASE WHEN direction = 'INBOUND' THEN 1 ELSE 0 END) as inboundCalls,
              SUM(CASE WHEN direction = 'INTERNAL' THEN 1 ELSE 0 END) as internalCalls,
              SUM(CASE WHEN outcome != 'ANSWERED' THEN 1 ELSE 0 END) as unansweredCalls,
              SUM(CASE WHEN billing_status = 'UNRATED' THEN 1 ELSE 0 END) as unratedCalls,
              COALESCE(SUM(total_duration_sec), 0) as totalDurationSec,
              COALESCE(SUM(base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(subscriber_charge_centavos), 0) as subscriberChargeCentavos,
              COALESCE(SUM(tax_centavos), 0) as taxCentavos
       FROM logical_calls WHERE ${whereSql}`
    )
    .get(...params) as Record<string, number>;

  const byDestination = db
    .prepare(
      `SELECT destination_type as name, COUNT(*) as count,
              COALESCE(SUM(base_cost_centavos), 0) as baseCostCentavos,
              COALESCE(SUM(subscriber_charge_centavos), 0) as subscriberChargeCentavos
       FROM logical_calls WHERE ${whereSql}
       GROUP BY destination_type ORDER BY subscriberChargeCentavos DESC`
    )
    .all(...params);

  const byHour = db
    .prepare(
      `SELECT substr(started_at, 12, 2) as hour,
              SUM(CASE WHEN direction = 'OUTBOUND' THEN 1 ELSE 0 END) as outbound,
              SUM(CASE WHEN direction = 'INBOUND' THEN 1 ELSE 0 END) as inbound,
              SUM(CASE WHEN direction = 'INTERNAL' THEN 1 ELSE 0 END) as internal,
              COALESCE(SUM(subscriber_charge_centavos), 0) as costCentavos
       FROM logical_calls WHERE ${whereSql}
       GROUP BY substr(started_at, 12, 2)
       ORDER BY hour ASC`
    )
    .all(...params);

  const byDepartment = db
    .prepare(
      `SELECT COALESCE(d.name, 'Unassigned') as name, COUNT(*) as calls,
              COALESCE(SUM(lc.subscriber_charge_centavos), 0) as chargeCentavos
       FROM logical_calls lc
       LEFT JOIN departments d ON d.id = lc.department_id
       WHERE ${whereSql.replace(/\b(site_id|started_at|department_id)\b/g, 'lc.$1')}
       GROUP BY d.id ORDER BY chargeCentavos DESC`
    )
    .all(...params);

  const topExtensions = db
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
       WHERE ${whereSql.replace(/\b(site_id|started_at|department_id)\b/g, 'lc.$1')}
       GROUP BY lc.pbx_id, lc.extension_number, emp.id
       ORDER BY chargeCentavos DESC, calls DESC LIMIT 6`
    )
    .all(...params);

  const controllers = db
    .prepare(
      `SELECT p.id, p.name, s.name as siteName, p.ip_address as ipAddress, p.smdr_port as smdrPort,
              p.status, p.parser_profile as parserProfile, p.records_received as recordsReceived,
              p.error_count as errorCount, p.last_record_at as lastRecordAt
       FROM pbx_systems p JOIN sites s ON s.id = p.site_id`
    )
    .all();

  const openQuarantine = (
    db.prepare('SELECT COUNT(*) as cnt FROM smdr_parse_errors WHERE resolved = 0').get() as { cnt: number }
  ).cnt;
  const openAlerts = (
    db.prepare('SELECT COUNT(*) as cnt FROM alert_events WHERE acknowledged = 0').get() as { cnt: number }
  ).cnt;

  res.json({
    kpis,
    byDestination,
    byHour,
    byDepartment,
    topExtensions,
    controllers,
    openQuarantine,
    openAlerts,
    simulator: getSimulatorStatus(),
  });
});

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

  const where: string[] = ['1=1'];
  const params: unknown[] = [];

  if (typeof req.query.direction === 'string' && req.query.direction !== 'ALL') {
    where.push('lc.direction = ?');
    params.push(req.query.direction);
  }
  if (typeof req.query.destinationType === 'string' && req.query.destinationType !== 'ALL') {
    where.push('lc.destination_type = ?');
    params.push(req.query.destinationType);
  }
  if (typeof req.query.billingStatus === 'string' && req.query.billingStatus !== 'ALL') {
    where.push('lc.billing_status = ?');
    params.push(req.query.billingStatus);
  }
  if (req.query.pbxId !== undefined && req.query.pbxId !== '') {
    const pbxId = parsePositiveInt(req.query.pbxId);
    if (!pbxId) {
      res.status(400).json({ error: 'Invalid pbxId query parameter' });
      return;
    }
    where.push('lc.pbx_id = ?');
    params.push(pbxId);
  }
  if (req.query.siteId !== undefined && req.query.siteId !== '') {
    const siteId = parsePositiveInt(req.query.siteId);
    if (!siteId) {
      res.status(400).json({ error: 'Invalid siteId query parameter' });
      return;
    }
    where.push('lc.site_id = ?');
    params.push(siteId);
  }
  if (typeof req.query.search === 'string' && req.query.search.trim()) {
    const q = `%${req.query.search.trim()}%`;
    where.push(
      '(lc.calling_party LIKE ? OR lc.called_party LIKE ? OR lc.dialed_digits LIKE ? OR lc.normalized_number LIKE ? OR lc.call_identifier LIKE ? OR COALESCE(emp.full_name, "") LIKE ?)'
    );
    params.push(q, q, q, q, q, q);
  }
  const deptScope = getDepartmentScope(req.user);
  if (deptScope.scoped) {
    if (deptScope.departmentId) {
      where.push('lc.department_id = ?');
      params.push(deptScope.departmentId);
    } else {
      where.push('1 = 0');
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

  const items = db
    .prepare(
      `SELECT lc.*, p.name as pbx_name, s.name as site_name,
              emp.full_name as employee_name, d.name as department_name, tg.name as trunk_group_name
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       JOIN sites s ON s.id = lc.site_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN trunk_groups tg ON tg.id = lc.trunk_group_id
       WHERE ${whereSql}
       ORDER BY lc.started_at DESC, lc.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset);

  res.json({ items, total, page, limit });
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
              emp.full_name as employee_name, d.name as department_name, cc.code as cost_center_code
       FROM logical_calls lc
       JOIN pbx_systems p ON p.id = lc.pbx_id
       JOIN sites s ON s.id = lc.site_id
       LEFT JOIN employees emp ON emp.id = lc.employee_id
       LEFT JOIN departments d ON d.id = lc.department_id
       LEFT JOIN cost_centers cc ON cc.id = lc.cost_center_id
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

  const legs = db
    .prepare(
      `SELECT cl.*, r.raw_text, r.record_length, r.source_type, r.received_at
       FROM call_legs cl
       JOIN raw_smdr_records r ON r.id = cl.raw_record_id
       WHERE cl.logical_call_id = ?
       ORDER BY cl.started_at ASC, cl.id ASC`
    )
    .all(id);

  const charges = db
    .prepare(
      `SELECT ch.*, tp.name as tariff_plan_name, rv.version_name as rate_version_name
       FROM call_charges ch
       LEFT JOIN tariff_plans tp ON tp.id = ch.tariff_plan_id
       LEFT JOIN rate_versions rv ON rv.id = ch.rate_version_id
       WHERE ch.logical_call_id = ?
       ORDER BY ch.id DESC`
    )
    .all(id);

  res.json({ call, legs, charges });
});

// Interactive Philippine Dialing Classifier
apiRouter.post('/classification/test', requireAuth, (req, res) => {
  const schema = z.object({
    homeAreaCode: z.string().min(2).max(5),
    trunkAccessCode: z.string().max(4).default('9'),
    digitInputMode: z.enum(['user', 'smdr']),
    dialedNumber: z.string(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid classification test payload' });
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

// Interactive Costing Simulator & Re-Rating
apiRouter.post('/rating/preview', requireAuth, (req, res) => {
  const schema = z.object({
    durationSec: z.number().min(0).max(86400),
    initialChargePhp: z.number().min(0),
    initialIntervalSec: z.number().int().min(1),
    subsequentChargePhp: z.number().min(0),
    subsequentIntervalSec: z.number().int().min(1),
    connectionFeePhp: z.number().min(0).default(0),
    subscriberMarkupPct: z.number().min(0).max(500).default(15),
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
    initialChargeCentavos: Math.round(d.initialChargePhp * 100),
    initialIntervalSec: d.initialIntervalSec,
    subsequentChargeCentavos: Math.round(d.subsequentChargePhp * 100),
    subsequentIntervalSec: d.subsequentIntervalSec,
    connectionFeeCentavos: Math.round(d.connectionFeePhp * 100),
    subscriberMarkupPct: d.subscriberMarkupPct,
    roundingMode: d.roundingMode,
    taxPercent: d.taxPercent,
  });
  res.json(result);
});

apiRouter.post('/rating/rerate', requireAuth, requireRole('Billing Administrator', 'System Administrator'), (req, res) => {
  const schema = z.object({
    callIds: z.array(z.number().int().positive()).max(500).optional(),
    onlyUnrated: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid rerate payload' });
    return;
  }

  let callsSql =
    `SELECT lc.id, lc.pbx_id, lc.direction, lc.destination_type, lc.outcome, lc.billable_duration_sec,
            lc.normalized_number, lc.trunk_group_id, bp.status as period_status
     FROM logical_calls lc
     LEFT JOIN billing_periods bp ON bp.id = lc.billing_period_id
     WHERE COALESCE(bp.status, 'open') = 'open'`;
  if (parsed.data.onlyUnrated) {
    callsSql += " AND lc.billing_status = 'UNRATED'";
  } else if (parsed.data.callIds && parsed.data.callIds.length > 0) {
    callsSql += ` AND lc.id IN (${parsed.data.callIds.map(() => '?').join(',')})`;
  }

  const calls = (
    parsed.data.callIds && !parsed.data.onlyUnrated && parsed.data.callIds.length > 0
      ? db.prepare(callsSql).all(...parsed.data.callIds)
      : db.prepare(callsSql).all()
  ) as Array<{
    id: number;
    pbx_id: number;
    direction: string;
    destination_type: string;
    outcome: string;
    billable_duration_sec: number;
    normalized_number: string | null;
    trunk_group_id: number | null;
  }>;

  let rerated = 0;
  db.transaction(() => {
    for (const c of calls) {
      let planId: number | null = null;
      if (c.trunk_group_id) {
        const tg = db
          .prepare('SELECT tariff_plan_id FROM trunk_groups WHERE id = ?')
          .get(c.trunk_group_id) as { tariff_plan_id: number | null } | undefined;
        planId = tg?.tariff_plan_id ?? null;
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
      if (!planId) continue;

      const planRow = db
        .prepare('SELECT local_calls_free FROM tariff_plans WHERE id = ?')
        .get(planId) as { local_calls_free: number } | undefined;
      const localCallsFree = planRow ? Boolean(planRow.local_calls_free) : true;

      const rv = db
        .prepare('SELECT id FROM rate_versions WHERE tariff_plan_id = ? AND is_active = 1 ORDER BY effective_from DESC LIMIT 1')
        .get(planId) as { id: number } | undefined;
      if (!rv) continue;

      const rawPatterns = db
        .prepare(
          `SELECT id, rate_name as rateName, call_type as callType, pattern, priority,
                  initial_charge_centavos as initialChargeCentavos, initial_interval_sec as initialIntervalSec,
                  subsequent_charge_centavos as subsequentChargeCentavos, subsequent_interval_sec as subsequentIntervalSec,
                  subscriber_markup_pct as subscriberMarkupPct, min_duration_sec as minDurationSec,
                  connection_fee_centavos as connectionFeeCentavos, rounding_mode as roundingMode,
                  time_band as timeBand, tax_percent as taxPercent, enabled
           FROM digit_patterns WHERE rate_version_id = ?`
        )
        .all(rv.id) as Array<Omit<RatingPatternRule, 'enabled'> & { enabled: number }>;

      const trace = rateClassifiedCall({
        direction: c.direction,
        destinationType: c.destination_type,
        outcome: c.outcome,
        durationSec: c.billable_duration_sec,
        normalizedDigits: c.normalized_number ?? '',
        patterns: rawPatterns.map((p) => ({ ...p, enabled: Boolean(p.enabled) })),
        localCallsFree,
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
        planId,
        rv.id,
        trace.matchedPatternId,
        trace.baseSubtotalCentavos,
        trace.subscriberChargeCentavos,
        trace.taxCentavos,
        JSON.stringify(trace)
      );
      rerated++;
    }
  })();

  logAudit(req.user!.username, 'RERATE_CALLS', 'logical_calls', null, `Re-rated ${rerated} open-period call records.`);
  res.json({ rerated });
});

// PBX Systems & Collector Management
apiRouter.get('/pbx', requireAuth, (_req, res) => {
  const controllers = db
    .prepare(
      `SELECT p.*, s.name as site_name, s.home_area_code as site_home_area_code,
              tp.name as tariff_plan_name,
              ac.area_name as home_area_name, ac.region as home_area_region
       FROM pbx_systems p
       JOIN sites s ON s.id = p.site_id
       LEFT JOIN tariff_plans tp ON tp.id = p.default_tariff_plan_id
       LEFT JOIN area_codes ac ON ac.area_code = p.home_area_code`
    )
    .all();
  const events = db
    .prepare(
      `SELECT e.*, p.name as pbx_name
       FROM pbx_connection_events e JOIN pbx_systems p ON p.id = e.pbx_id
       ORDER BY e.id DESC LIMIT 40`
    )
    .all();
  res.json({
    controllers,
    events,
    profiles: Object.values(SMDR_PROFILES).map((p) => ({
      code: p.code,
      name: p.name,
      recordLength: p.recordLength,
    })),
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
  const schema = z.object({ tariffPlanId: z.number().int().nullable() });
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
    siteId: z.number().int().positive(),
    name: z.string().min(2).max(80),
    ipAddress: z.string().trim().min(3).max(120),
    smdrPort: z.number().int().min(1).max(65535).default(1752),
    systemId: z.string().trim().min(1).max(10),
    softwareVersion: z.string().trim().min(1).max(20).default('10.6'),
    parserProfile: z.string().default('level2_207'),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/).optional(),
    trunkAccessCode: z.string().trim().max(4).default('9'),
    digitInputMode: z.enum(['user', 'smdr']).default('smdr'),
    defaultTariffPlanId: z.number().int().positive().nullable().optional(),
    collectionEnabled: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid PBX configuration', issues: parsed.error.issues });
    return;
  }
  const d = parsed.data;
  if (!PROFILE_CODE_SET.has(d.parserProfile)) {
    res.status(400).json({ error: `Unsupported SMDR parser profile "${d.parserProfile}".` });
    return;
  }
  const site = db.prepare('SELECT id, home_area_code FROM sites WHERE id = ?').get(d.siteId) as
    | { id: number; home_area_code: string }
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
        site_id, name, ip_address, smdr_port, system_id, software_version, parser_profile,
        collection_enabled, home_area_code, trunk_access_code, digit_input_mode, default_tariff_plan_id,
        status, smdr_options_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      d.siteId,
      d.name.trim(),
      d.ipAddress.trim(),
      d.smdrPort,
      d.systemId.trim(),
      d.softwareVersion.trim(),
      d.parserProfile,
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
        collection_enabled: number;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'PBX controller not found' });
    return;
  }

  const schema = z.object({
    siteId: z.number().int().positive().optional(),
    name: z.string().trim().min(2).max(80).optional(),
    ipAddress: z.string().trim().min(3).max(120).optional(),
    smdrPort: z.number().int().min(1).max(65535).optional(),
    systemId: z.string().trim().min(1).max(10).optional(),
    softwareVersion: z.string().trim().min(1).max(20).optional(),
    parserProfile: z.string().min(2).max(40).optional(),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/).optional(),
    trunkAccessCode: z.string().trim().max(4).optional(),
    digitInputMode: z.enum(['user', 'smdr']).optional(),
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

  const nextSiteId = d.siteId ?? existing.site_id;
  const nextName = d.name ?? existing.name;
  const nextIp = d.ipAddress ?? existing.ip_address;
  const nextPort = d.smdrPort ?? existing.smdr_port;
  const nextSysId = d.systemId ?? existing.system_id;
  const nextSw = d.softwareVersion ?? existing.software_version;
  const nextProfile = d.parserProfile ?? existing.parser_profile;
  const nextHomeArea = d.homeAreaCode ?? (d.siteId !== undefined && d.siteId !== existing.site_id && targetSiteArea ? targetSiteArea : existing.home_area_code);
  const nextTrunkAccess = d.trunkAccessCode ?? existing.trunk_access_code;
  const nextDigitMode = d.digitInputMode ?? existing.digit_input_mode;
  const nextPlanId = d.defaultTariffPlanId !== undefined ? d.defaultTariffPlanId : existing.default_tariff_plan_id;
  const nextEnabled = d.collectionEnabled !== undefined ? (d.collectionEnabled ? 1 : 0) : existing.collection_enabled;

  db.prepare(
    `UPDATE pbx_systems
     SET site_id = ?, name = ?, ip_address = ?, smdr_port = ?, system_id = ?, software_version = ?,
         parser_profile = ?, home_area_code = ?, trunk_access_code = ?, digit_input_mode = ?,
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
    nextHomeArea,
    nextTrunkAccess,
    nextDigitMode,
    nextPlanId,
    nextEnabled,
    id
  );

  if (nextEnabled) {
    smdrCollector.connectController(id);
  } else {
    smdrCollector.disconnectController(id);
    db.prepare("UPDATE pbx_systems SET status = 'disabled' WHERE id = ?").run(id);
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

  smdrCollector.disconnectController(id);
  db.transaction(() => {
    db.prepare('DELETE FROM alert_events WHERE pbx_id = ? OR logical_call_id IN (SELECT id FROM logical_calls WHERE pbx_id = ?)').run(id, id);
    db.prepare('DELETE FROM call_legs WHERE pbx_id = ?').run(id);
    db.prepare('DELETE FROM call_charges WHERE logical_call_id IN (SELECT id FROM logical_calls WHERE pbx_id = ?)').run(id);
    db.prepare('DELETE FROM logical_calls WHERE pbx_id = ?').run(id);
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
  res.json({ profiles: Object.values(SMDR_PROFILES) });
});

apiRouter.get('/smdr/errors', requireAuth, (_req, res) => {
  const errors = db
    .prepare(
      `SELECT e.*, p.name as pbx_name, p.parser_profile as configured_profile
       FROM smdr_parse_errors e
       JOIN pbx_systems p ON p.id = e.pbx_id
       ORDER BY e.resolved ASC, e.id DESC LIMIT 100`
    )
    .all();
  const rawRecords = db
    .prepare(
      `SELECT r.*, p.name as pbx_name
       FROM raw_smdr_records r JOIN pbx_systems p ON p.id = r.pbx_id
       ORDER BY r.id DESC LIMIT 60`
    )
    .all();
  res.json({ errors, rawRecords });
});

apiRouter.post('/smdr/import', requireAuth, requireRole('System Administrator'), upload.single('file'), (req, res) => {
  const rawPbxId = req.body?.pbxId;
  const pbxId = rawPbxId !== undefined && rawPbxId !== '' ? parsePositiveInt(rawPbxId) : 1;
  let fileName = 'pasted_smdr.log';
  let content = typeof req.body?.content === 'string' ? req.body.content : '';
  let resolvedUpload: string | null = null;

  try {
    if (req.file) {
      resolvedUpload = path.resolve(req.file.path);
      if (!resolvedUpload.startsWith(IMPORTS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid upload path' });
        return;
      }
      fileName = req.file.originalname;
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
    errorIds: z.array(z.number().int().positive()).min(1),
    overrideProfileCode: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid reprocess payload' });
    return;
  }
  if (parsed.data.overrideProfileCode && !PROFILE_CODE_SET.has(parsed.data.overrideProfileCode)) {
    res.status(400).json({ error: `Unsupported override profile "${parsed.data.overrideProfileCode}".` });
    return;
  }
  const result = reprocessQuarantinedRecords(parsed.data.errorIds, parsed.data.overrideProfileCode);
  logAudit(req.user!.username, 'REPROCESS_SMDR', 'smdr_parse_errors', null, `Reprocessed ${parsed.data.errorIds.length} records: ${result.resolved} resolved`);
  res.json(result);
});

// Carrier-Neutral Tariff Plans, Outbound Rules & Billing Periods
apiRouter.get('/tariffs', requireAuth, (_req, res) => {
  const plans = db.prepare('SELECT * FROM tariff_plans ORDER BY is_default DESC, id ASC').all();
  const versions = db.prepare('SELECT * FROM rate_versions ORDER BY effective_from DESC, id DESC').all();
  const patterns = db.prepare('SELECT * FROM digit_patterns ORDER BY call_type, priority DESC, id ASC').all();
  const periods = db.prepare('SELECT * FROM billing_periods ORDER BY period_code DESC').all();
  const adjustments = db
    .prepare(
      `SELECT ba.*, bp.period_code, d.name as department_name
       FROM billing_adjustments ba
       JOIN billing_periods bp ON bp.id = ba.billing_period_id
       LEFT JOIN departments d ON d.id = ba.department_id
       ORDER BY ba.id DESC`
    )
    .all();
  res.json({ plans, versions, patterns, periods, adjustments });
});

apiRouter.post('/tariffs/plans', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    name: z.string().min(2).max(80),
    description: z.string().max(240).default(''),
    localCallsFree: z.boolean().default(true),
    taxPercent: z.number().int().min(0).max(50).default(12),
    isDefault: z.boolean().default(false),
    seedDefaultRules: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff plan payload' });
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
    name: z.string().min(2).max(80).optional(),
    description: z.string().max(240).optional(),
    localCallsFree: z.boolean().optional(),
    taxPercent: z.number().int().min(0).max(50).optional(),
    isDefault: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff plan update' });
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
      d.name?.trim() ?? existing.name,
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
  db.transaction(() => {
    db.prepare('UPDATE pbx_systems SET default_tariff_plan_id = NULL WHERE default_tariff_plan_id = ?').run(id);
    db.prepare('UPDATE trunk_groups SET tariff_plan_id = NULL WHERE tariff_plan_id = ?').run(id);
    db.prepare('UPDATE call_charges SET tariff_plan_id = NULL WHERE tariff_plan_id = ?').run(id);
    db.prepare('DELETE FROM tariff_plans WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_TARIFF_PLAN', 'tariff_plans', id, `Deleted tariff plan ${plan.name}`);
  res.json({ deleted: true });
});

apiRouter.post('/tariffs/patterns', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    rateVersionId: z.number().int().positive(),
    rateName: z.string().min(2).max(80),
    callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE']),
    pattern: z.string().min(1).max(60),
    priority: z.number().int().min(1).max(999).default(25),
    initialChargePhp: z.number().min(0),
    initialIntervalSec: z.number().int().min(1),
    subsequentChargePhp: z.number().min(0),
    subsequentIntervalSec: z.number().int().min(1),
    connectionFeePhp: z.number().min(0).default(0),
    minDurationSec: z.number().int().min(0).default(0),
    subscriberMarkupPct: z.number().min(0).max(300).default(15),
    roundingMode: z.enum(['ceil', 'proportional']).default('ceil'),
    taxPercent: z.number().min(0).max(50).default(12),
    enabled: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff pattern' });
    return;
  }
  const d = parsed.data;
  if (!db.prepare('SELECT id FROM rate_versions WHERE id = ?').get(d.rateVersionId)) {
    res.status(404).json({ error: 'Rate version not found' });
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
        connection_fee_centavos, min_duration_sec, subscriber_markup_pct, rounding_mode, tax_percent, enabled
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      d.rateVersionId,
      d.rateName.trim(),
      d.callType,
      cleanPattern,
      d.priority,
      Math.round(d.initialChargePhp * 100),
      d.initialIntervalSec,
      Math.round(d.subsequentChargePhp * 100),
      d.subsequentIntervalSec,
      Math.round(d.connectionFeePhp * 100),
      d.minDurationSec,
      d.subscriberMarkupPct,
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
    rateName: z.string().min(2).max(80).optional(),
    callType: z.enum(['LOCAL', 'NDD', 'MOBILE', 'IDD', 'TOLL_FREE']).optional(),
    pattern: z.string().min(1).max(60).optional(),
    priority: z.number().int().min(1).max(999).optional(),
    initialChargePhp: z.number().min(0).optional(),
    initialIntervalSec: z.number().int().min(1).optional(),
    subsequentChargePhp: z.number().min(0).optional(),
    subsequentIntervalSec: z.number().int().min(1).optional(),
    connectionFeePhp: z.number().min(0).optional(),
    minDurationSec: z.number().int().min(0).optional(),
    subscriberMarkupPct: z.number().min(0).max(300).optional(),
    roundingMode: z.enum(['ceil', 'proportional']).optional(),
    taxPercent: z.number().min(0).max(50).optional(),
    enabled: z.boolean().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff pattern update' });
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
        min_duration_sec: number;
        subscriber_markup_pct: number;
        rounding_mode: string;
        tax_percent: number;
        enabled: number;
      }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Tariff rule not found' });
    return;
  }
  const d = parsed.data;
  if (d.pattern !== undefined) {
    const regexCheck = isSafeRegexPattern(d.pattern);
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
         connection_fee_centavos = ?, min_duration_sec = ?,
         subscriber_markup_pct = ?, rounding_mode = ?, tax_percent = ?, enabled = ?
     WHERE id = ?`
  ).run(
    d.rateName?.trim() ?? existing.rate_name,
    d.callType ?? existing.call_type,
    d.pattern?.trim() ?? existing.pattern,
    d.priority ?? existing.priority,
    d.initialChargePhp !== undefined ? Math.round(d.initialChargePhp * 100) : existing.initial_charge_centavos,
    d.initialIntervalSec ?? existing.initial_interval_sec,
    d.subsequentChargePhp !== undefined ? Math.round(d.subsequentChargePhp * 100) : existing.subsequent_charge_centavos,
    d.subsequentIntervalSec ?? existing.subsequent_interval_sec,
    d.connectionFeePhp !== undefined ? Math.round(d.connectionFeePhp * 100) : existing.connection_fee_centavos,
    d.minDurationSec ?? existing.min_duration_sec,
    d.subscriberMarkupPct ?? existing.subscriber_markup_pct,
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
  db.transaction(() => {
    db.prepare('UPDATE call_charges SET digit_pattern_id = NULL WHERE digit_pattern_id = ?').run(id);
    db.prepare('DELETE FROM digit_patterns WHERE id = ?').run(id);
  })();
  logAudit(req.user!.username, 'DELETE_TARIFF_PATTERN', 'digit_patterns', id, `Deleted tariff rule #${id}`);
  res.json({ deleted: true });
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
  const info = db
    .prepare("INSERT INTO billing_periods (period_code, start_date, end_date, status) VALUES (?, ?, ?, 'open')")
    .run(periodCode, startDate, endDate);
  const id = Number(info.lastInsertRowid);
  logAudit(req.user!.username, 'CREATE_BILLING_PERIOD', 'billing_periods', id, `Opened billing period ${periodCode} (${startDate} to ${endDate})`);
  res.status(201).json({ id, periodCode, startDate, endDate, status: 'open' });
});

apiRouter.post('/accounting/periods/:id/lock', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const id = parsePositiveInt(req.params.id);
  if (!id) {
    res.status(400).json({ error: 'Invalid billing period ID' });
    return;
  }
  const period = db.prepare('SELECT id, period_code, status FROM billing_periods WHERE id = ?').get(id) as
    | { id: number; period_code: string; status: string }
    | undefined;
  if (!period) {
    res.status(404).json({ error: 'Billing period not found' });
    return;
  }
  if (period.status === 'locked') {
    res.status(409).json({ error: `Billing period ${period.period_code} is already locked.` });
    return;
  }
  db.prepare("UPDATE billing_periods SET status = 'locked', locked_at = datetime('now'), locked_by = ? WHERE id = ?").run(
    req.user!.username,
    id
  );
  logAudit(req.user!.username, 'LOCK_BILLING_PERIOD', 'billing_periods', id, `Finalized and locked billing period ${period.period_code}`);
  res.json({ locked: true });
});

apiRouter.post('/accounting/adjustments', requireAuth, requireRole('Billing Administrator'), (req, res) => {
  const schema = z.object({
    billingPeriodId: z.number().int().positive(),
    departmentId: z.number().int().positive().nullable().optional(),
    amountPhp: z.number().finite().min(-1000000).max(1000000),
    reason: z.string().trim().min(3).max(200),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid adjustment payload' });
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
      Math.round(parsed.data.amountPhp * 100),
      parsed.data.reason,
      req.user!.username
    );
  logAudit(req.user!.username, 'CREATE_ADJUSTMENT', 'billing_adjustments', Number(info.lastInsertRowid), parsed.data.reason);
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

// Enterprise & Organization Management
apiRouter.get('/organization', requireAuth, (_req, res) => {
  const enterprise = db.prepare('SELECT * FROM enterprises LIMIT 1').get();
  const sites = db.prepare('SELECT * FROM sites').all();
  const departments = db.prepare('SELECT d.*, s.name as site_name FROM departments d LEFT JOIN sites s ON s.id = d.site_id').all();
  const costCenters = db.prepare('SELECT * FROM cost_centers').all();
  const employees = db
    .prepare(
      `SELECT e.*, d.name as department_name, cc.code as cost_center_code, s.name as site_name
       FROM employees e
       LEFT JOIN departments d ON d.id = e.department_id
       LEFT JOIN cost_centers cc ON cc.id = e.cost_center_id
       LEFT JOIN sites s ON s.id = e.site_id`
    )
    .all();
  const extensions = db
    .prepare(
      `SELECT ext.*, p.name as pbx_name, s.name as site_name, emp.full_name as assigned_employee, ea.effective_from
       FROM extensions ext
       JOIN pbx_systems p ON p.id = ext.pbx_id
       JOIN sites s ON s.id = p.site_id
       LEFT JOIN extension_assignments ea ON ea.extension_id = ext.id AND ea.effective_to IS NULL
       LEFT JOIN employees emp ON emp.id = ea.employee_id
       ORDER BY p.id, ext.extension_number`
    )
    .all();
  const trunkGroups = db
    .prepare(
      `SELECT tg.*, p.name as pbx_name, tp.name as tariff_plan_name
       FROM trunk_groups tg
       JOIN pbx_systems p ON p.id = tg.pbx_id
       LEFT JOIN tariff_plans tp ON tp.id = tg.tariff_plan_id`
    )
    .all();
  const areaCodes = db.prepare('SELECT * FROM area_codes ORDER BY area_code').all();
  const accountCodes = db.prepare('SELECT ac.*, cc.code as cost_center_code FROM account_codes ac LEFT JOIN cost_centers cc ON cc.id = ac.cost_center_id').all();

  res.json({ enterprise, sites, departments, costCenters, employees, extensions, trunkGroups, areaCodes, accountCodes });
});

apiRouter.put('/organization/enterprise', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2).max(120),
    currency: z.string().trim().min(3).max(6).optional(),
    timezone: z.string().trim().min(2).max(60).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid enterprise profile details', issues: parsed.error.issues });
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
  db.prepare('UPDATE enterprises SET name = ?, currency = ?, timezone = ? WHERE id = ?').run(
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
    name: z.string().trim().min(2).max(80),
    siteCode: z.string().trim().min(2).max(20),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/).default('02'),
    timezone: z.string().trim().min(2).max(60).default('Asia/Manila'),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid site payload' });
    return;
  }
  const d = parsed.data;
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
    name: z.string().trim().min(2).max(80),
    siteCode: z.string().trim().min(2).max(20),
    homeAreaCode: z.string().trim().regex(/^0\d{1,3}$/),
    timezone: z.string().trim().min(2).max(60).default('Asia/Manila'),
    syncControllers: z.boolean().default(true),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid site update details', issues: parsed.error.issues });
    return;
  }

  const d = parsed.data;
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
  if (hasPbx > 0 || hasCalls > 0) {
    res.status(409).json({ error: 'Remove or reassign PBX controllers and call history on this site before deleting it.' });
    return;
  }
  db.transaction(() => {
    db.prepare('DELETE FROM departments WHERE site_id = ?').run(id);
    db.prepare('DELETE FROM employees WHERE site_id = ?').run(id);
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
  const schema = z.object({ tariffPlanId: z.number().int().nullable() });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid tariff plan selection' });
    return;
  }
  if (!db.prepare('SELECT id FROM trunk_groups WHERE id = ?').get(id)) {
    res.status(404).json({ error: 'Trunk group not found' });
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

apiRouter.post('/organization/area-codes', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    areaCode: z.string().regex(/^0\d{1,3}$/),
    areaName: z.string().min(2).max(80),
    region: z.string().min(2).max(80),
    subscriberLength: z.number().int().min(5).max(9),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid area code definition' });
    return;
  }
  const d = parsed.data;
  db.prepare(
    "INSERT OR REPLACE INTO area_codes (country, country_code, area_code, area_name, region, subscriber_length, verified, source_reference, status) VALUES ('Philippines', '63', ?, ?, ?, ?, 1, 'Admin Directory', 'active')"
  ).run(d.areaCode, d.areaName, d.region, d.subscriberLength);
  logAudit(req.user!.username, 'UPSERT_AREA_CODE', 'area_codes', d.areaCode, `${d.areaName} (${d.subscriberLength} digits)`);
  res.status(201).json({ ok: true });
});

apiRouter.post('/organization/employees', requireAuth, requireRole('System Administrator'), (req, res) => {
  const schema = z.object({
    employeeCode: z.string().min(2).max(30),
    fullName: z.string().min(2).max(80),
    email: z.string().email().optional().or(z.literal('')),
    departmentId: z.number().int().positive().nullable(),
    siteId: z.number().int().positive(),
    pbxId: z.number().int().positive().optional(),
    extensionNumber: z.string().min(3).max(10).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid employee payload' });
    return;
  }
  const d = parsed.data;
  if (db.prepare('SELECT id FROM employees WHERE employee_code = ?').get(d.employeeCode.trim())) {
    res.status(409).json({ error: `Employee code "${d.employeeCode.trim()}" already exists.` });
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
  if (d.pbxId && d.extensionNumber && !db.prepare('SELECT id FROM pbx_systems WHERE id = ?').get(d.pbxId)) {
    res.status(404).json({ error: 'Selected PBX controller not found.' });
    return;
  }
  const empId = db.transaction(() => {
    const newId = Number(
      db
        .prepare('INSERT INTO employees (employee_code, full_name, email, department_id, site_id) VALUES (?, ?, ?, ?, ?)')
        .run(d.employeeCode.trim(), d.fullName.trim(), d.email || null, d.departmentId, d.siteId).lastInsertRowid
    );
    if (d.pbxId && d.extensionNumber) {
      const extRow = db
        .prepare('SELECT id FROM extensions WHERE pbx_id = ? AND extension_number = ?')
        .get(d.pbxId, d.extensionNumber.trim()) as { id: number } | undefined;
      const extId = extRow
        ? extRow.id
        : Number(
            db
              .prepare("INSERT INTO extensions (pbx_id, extension_number, label, extension_type) VALUES (?, ?, ?, 'station')")
              .run(d.pbxId, d.extensionNumber.trim(), d.fullName.trim()).lastInsertRowid
          );
      db.prepare("UPDATE extension_assignments SET effective_to = date('now') WHERE extension_id = ? AND effective_to IS NULL").run(extId);
      db.prepare("INSERT INTO extension_assignments (extension_id, employee_id, effective_from) VALUES (?, ?, date('now'))").run(extId, newId);
    }
    return newId;
  })();
  logAudit(req.user!.username, 'CREATE_EMPLOYEE', 'employees', empId, `${d.fullName} (${d.employeeCode})`);
  res.status(201).json({ id: empId });
});

// Reports & Exports
apiRouter.get('/reports/catalog', requireAuth, (req, res) => {
  const allJobs = db.prepare('SELECT * FROM report_jobs ORDER BY id DESC LIMIT 60').all() as Array<{
    id: number;
    filters_json: string;
    [key: string]: unknown;
  }>;
  const deptScope = getDepartmentScope(req.user);
  const jobs = deptScope.scoped
    ? allJobs.filter((j) => {
        if (!deptScope.departmentId) return false;
        try {
          const parsedFilters = JSON.parse(j.filters_json) as { departmentId?: number };
          return parsedFilters.departmentId === deptScope.departmentId;
        } catch {
          return false;
        }
      })
    : allJobs.slice(0, 30);
  const schedules = db.prepare('SELECT * FROM report_schedules ORDER BY id DESC').all();
  res.json({ catalog: REPORT_CATALOG, jobs: jobs.slice(0, 30), schedules });
});

apiRouter.post('/reports/preview', requireAuth, (req, res) => {
  const reportType = String(req.body?.reportType || 'detailed_calls');
  if (!REPORT_ID_SET.has(reportType)) {
    res.status(400).json({ error: `Unsupported report type "${reportType}".` });
    return;
  }
  const rawSiteId = req.body?.siteId;
  const siteId = rawSiteId !== undefined && rawSiteId !== null && rawSiteId !== '' ? parsePositiveInt(rawSiteId) : undefined;
  if (rawSiteId !== undefined && rawSiteId !== null && rawSiteId !== '' && !siteId) {
    res.status(400).json({ error: 'Invalid siteId filter.' });
    return;
  }
  const rawDeptId = req.body?.departmentId;
  const parsedDeptId = rawDeptId !== undefined && rawDeptId !== null && rawDeptId !== '' ? parsePositiveInt(rawDeptId) : undefined;
  if (rawDeptId !== undefined && rawDeptId !== null && rawDeptId !== '' && !parsedDeptId) {
    res.status(400).json({ error: 'Invalid departmentId filter.' });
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
  const deptScope = getDepartmentScope(req.user);
  const scopedDepartmentId = deptScope.scoped ? (deptScope.departmentId ?? -1) : parsedDeptId;
  const dataset = buildReportDataset(reportType, {
    startDate: typeof rawStartDate === 'string' && rawStartDate ? rawStartDate : undefined,
    endDate: typeof rawEndDate === 'string' && rawEndDate ? rawEndDate : undefined,
    siteId: siteId ?? undefined,
    departmentId: scopedDepartmentId ?? undefined,
  });
  res.json(dataset);
});

apiRouter.post('/reports/generate', requireAuth, asyncHandler(async (req, res) => {
  const schema = z.object({
    reportType: z.string().min(2),
    format: z.enum(['csv', 'xlsx', 'pdf']),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    siteId: z.number().int().positive().optional(),
    departmentId: z.number().int().positive().optional(),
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
  const scopedDepartmentId = deptScope.scoped ? (deptScope.departmentId ?? -1) : parsed.data.departmentId;
  const result = await writeReportExportFile({
    reportType: parsed.data.reportType,
    format: parsed.data.format,
    filters: {
      startDate: parsed.data.startDate || undefined,
      endDate: parsed.data.endDate || undefined,
      siteId: parsed.data.siteId,
      departmentId: scopedDepartmentId,
    },
    generatedBy: req.user!.username,
  });
  logAudit(req.user!.username, 'GENERATE_REPORT', 'report_jobs', result.jobId, `Exported ${result.fileName} (${result.rowCount} rows)`);
  res.json(result);
}));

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
    try {
      const parsedFilters = JSON.parse(job.filters_json) as { departmentId?: number };
      jobDeptId = typeof parsedFilters.departmentId === 'number' ? parsedFilters.departmentId : null;
    } catch {
      jobDeptId = null;
    }
    if (!deptScope.departmentId || jobDeptId !== deptScope.departmentId) {
      res.status(403).json({ error: 'Insufficient permissions for this report artifact.' });
      return;
    }
  }
  const safePath = path.resolve(REPORTS_DIR, path.basename(job.file_name));
  if (!safePath.startsWith(REPORTS_DIR + path.sep) || !fs.existsSync(safePath)) {
    res.status(404).json({ error: 'Report file missing' });
    return;
  }
  res.download(safePath, path.basename(job.file_name));
});

// Alerts
apiRouter.get('/alerts', requireAuth, (req, res) => {
  const rules = db.prepare('SELECT * FROM alert_rules').all();
  const deptScope = getDepartmentScope(req.user);
  const events = deptScope.scoped
    ? deptScope.departmentId
      ? db
          .prepare(
            `SELECT ae.*, p.name as pbx_name
             FROM alert_events ae
             LEFT JOIN pbx_systems p ON p.id = ae.pbx_id
             JOIN logical_calls lc ON lc.id = ae.logical_call_id
             WHERE lc.department_id = ?
             ORDER BY ae.acknowledged ASC, ae.id DESC LIMIT 100`
          )
          .all(deptScope.departmentId)
      : []
    : db
        .prepare(
          `SELECT ae.*, p.name as pbx_name
           FROM alert_events ae
           LEFT JOIN pbx_systems p ON p.id = ae.pbx_id
           ORDER BY ae.acknowledged ASC, ae.id DESC LIMIT 100`
        )
        .all();
  res.json({ rules, events });
});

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

// Administration, Users, Backups & Native Linux Deployment Console
apiRouter.get('/admin/overview', requireAuth, requireRole('System Administrator', 'Auditor'), (_req, res) => {
  const users = db
    .prepare('SELECT id, username, full_name, email, role, department_id, active, last_login_at, created_at FROM users ORDER BY id')
    .all();
  const departments = db.prepare('SELECT id, name, division FROM departments ORDER BY name').all();
  const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 80').all();
  const backups = fs.existsSync(BACKUPS_DIR)
    ? fs
        .readdirSync(BACKUPS_DIR)
        .filter((f) => f.endsWith('.db') || f.endsWith('.tar.gz'))
        .map((f) => {
          const st = fs.statSync(path.join(BACKUPS_DIR, f), { throwIfNoEntry: false });
          return st && st.isFile()
            ? { fileName: f, sizeBytes: st.size, createdAt: st.mtime.toISOString() }
            : null;
        })
        .filter((item): item is { fileName: string; sizeBytes: number; createdAt: string } => item !== null)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];

  const spoolSizeBytes = fs.existsSync(SPOOL_DIR)
    ? fs.readdirSync(SPOOL_DIR).reduce((acc, f) => {
        const st = fs.statSync(path.join(SPOOL_DIR, f), { throwIfNoEntry: false });
        return st && st.isFile() ? acc + st.size : acc;
      }, 0)
    : 0;

  res.json({ users, departments, auditLogs, backups, spoolSizeBytes, uiTheme: getUiThemeSettings() });
});

apiRouter.post('/admin/users', requireAuth, requireRole('Super Administrator'), (req, res) => {
  const schema = z.object({
    username: z.string().trim().min(3).max(40),
    fullName: z.string().trim().min(2).max(80),
    email: z.string().trim().email(),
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
    password: z.string().min(8).max(128),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid user details' });
    return;
  }
  const d = parsed.data;
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(d.username)) {
    res.status(409).json({ error: `Username "${d.username}" already exists.` });
    return;
  }
  if ((d.role === 'Department Manager' || d.role === 'Employee') && !d.departmentId) {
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
  const target = db.prepare('SELECT id, username, active FROM users WHERE id = ?').get(id) as
    | { id: number; username: string; active: number }
    | undefined;
  if (!target) {
    res.status(404).json({ error: 'Operator account not found' });
    return;
  }
  if (req.user && req.user.id === target.id) {
    res.status(409).json({ error: 'You cannot deactivate your own active administrator session.' });
    return;
  }
  const nextActive = target.active ? 0 : 1;
  db.prepare('UPDATE users SET active = ? WHERE id = ?').run(nextActive, id);
  logAudit(req.user!.username, 'TOGGLE_USER_ACTIVE', 'users', id, `${target.username} ${nextActive ? 'activated' : 'deactivated'}`);
  res.json({ active: Boolean(nextActive) });
});

apiRouter.post('/admin/backup', requireAuth, requireRole('System Administrator'), asyncHandler(async (req, res) => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `smdr-insight-backup-${stamp}.db`;
  const dest = path.resolve(BACKUPS_DIR, fileName);
  if (!dest.startsWith(BACKUPS_DIR + path.sep)) {
    res.status(400).json({ error: 'Invalid backup target' });
    return;
  }
  await db.backup(dest);
  logAudit(req.user!.username, 'CREATE_BACKUP', 'backup', fileName, `Database snapshot created (${DB_PATH})`);
  res.json({ fileName });
}));

apiRouter.get('/admin/backups/:fileName', requireAuth, requireRole('System Administrator'), (req, res) => {
  const cleanName = path.basename(String(req.params.fileName));
  const target = path.resolve(BACKUPS_DIR, cleanName);
  if (!target.startsWith(BACKUPS_DIR + path.sep) || !fs.existsSync(target)) {
    res.status(404).json({ error: 'Backup not found' });
    return;
  }
  res.download(target, cleanName);
});
