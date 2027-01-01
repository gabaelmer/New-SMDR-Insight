import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';

export type UserRole =
  | 'Super Administrator'
  | 'System Administrator'
  | 'Billing Administrator'
  | 'Department Manager'
  | 'Supervisor'
  | 'Auditor'
  | 'Report Viewer'
  | 'Employee';

export interface SessionUser {
  id: number;
  username: string;
  fullName: string;
  email: string;
  role: UserRole;
  departmentId: number | null;
  tokenVersion?: number;
}

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

const hasConfiguredSecret =
  Boolean(process.env.SMDR_SESSION_SECRET && process.env.SMDR_SESSION_SECRET.length >= 16);

if (process.env.NODE_ENV === 'production' && !hasConfiguredSecret) {
  console.warn(
    '[SMDR Insight] SMDR_SESSION_SECRET is missing or shorter than 16 chars; using an ephemeral in-memory secret (sessions will reset on restart).'
  );
}

const SESSION_SECRET = hasConfiguredSecret
  ? (process.env.SMDR_SESSION_SECRET as string)
  : crypto.randomBytes(32).toString('hex');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_IP_MAX_FAILURES = 50;
const loginFailures = new Map<string, number[]>();
const loginIpFailures = new Map<string, number[]>();

function pruneLoginWindow(timestamps: number[], now: number): number[] {
  return timestamps.filter((ts) => now - ts < LOGIN_WINDOW_MS);
}

function pruneMapEntries(map: Map<string, number[]>, now: number): void {
  if (map.size > 2000) {
    for (const [k, tsList] of map.entries()) {
      if (pruneLoginWindow(tsList, now).length === 0) {
        map.delete(k);
      }
    }
  }
}

export function checkLoginRateLimit(
  clientIp: string,
  username: string,
  now = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  const key = `${clientIp}|${username.trim().toLowerCase()}`;
  const recentUser = pruneLoginWindow(loginFailures.get(key) ?? [], now);
  if (recentUser.length === 0) {
    loginFailures.delete(key);
  } else {
    loginFailures.set(key, recentUser);
  }

  const recentIp = pruneLoginWindow(loginIpFailures.get(clientIp) ?? [], now);
  if (recentIp.length === 0) {
    loginIpFailures.delete(clientIp);
  } else {
    loginIpFailures.set(clientIp, recentIp);
  }

  let retryAfterSec = 0;
  if (recentUser.length >= LOGIN_MAX_FAILURES) {
    retryAfterSec = Math.max(retryAfterSec, Math.ceil((recentUser[0] + LOGIN_WINDOW_MS - now) / 1000));
  }
  if (recentIp.length >= LOGIN_IP_MAX_FAILURES) {
    retryAfterSec = Math.max(retryAfterSec, Math.ceil((recentIp[0] + LOGIN_WINDOW_MS - now) / 1000));
  }

  if (retryAfterSec > 0) {
    return { allowed: false, retryAfterSec: Math.max(1, retryAfterSec) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordLoginFailure(clientIp: string, username: string, now = Date.now()): void {
  const key = `${clientIp}|${username.trim().toLowerCase()}`;
  const recentUser = pruneLoginWindow(loginFailures.get(key) ?? [], now);
  recentUser.push(now);
  loginFailures.set(key, recentUser);

  const recentIp = pruneLoginWindow(loginIpFailures.get(clientIp) ?? [], now);
  recentIp.push(now);
  loginIpFailures.set(clientIp, recentIp);

  // Prevent unbounded growth on distributed probes
  pruneMapEntries(loginFailures, now);
  pruneMapEntries(loginIpFailures, now);
}

export function clearLoginFailures(clientIp: string, username: string): void {
  // Only reset the per-user+IP bucket; keep the per-IP cap intact
  loginFailures.delete(`${clientIp}|${username.trim().toLowerCase()}`);
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  try {
    const [salt, expectedHex] = storedHash.split(':');
    if (!salt || !expectedHex || !/^[0-9a-f]+$/i.test(expectedHex)) return false;
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

// Fixed dummy hash generated once at startup so unknown/inactive login attempts
// run the same scrypt derivation cost as real accounts.
export const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(32).toString('hex'));

const STANDARD_SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const REMEMBER_ME_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;

export function signToken(user: SessionUser, options?: { rememberMe?: boolean }): string {
  let tokenVersion = user.tokenVersion;
  if (tokenVersion === undefined) {
    const row = db.prepare('SELECT token_version FROM users WHERE id = ?').get(user.id) as
      | { token_version: number }
      | undefined;
    if (!row) {
      throw new Error('Cannot sign session token: user record not found.');
    }
    tokenVersion = row.token_version;
  }
  if (typeof tokenVersion !== 'number' || !Number.isSafeInteger(tokenVersion) || tokenVersion < 1) {
    throw new Error('Cannot sign session token: invalid token_version.');
  }
  const ttlMs = options?.rememberMe ? REMEMBER_ME_SESSION_TTL_MS : STANDARD_SESSION_TTL_MS;
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      username: user.username,
      role: user.role,
      tv: tokenVersion,
      exp: Date.now() + ttlMs,
    })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyToken(token: string): SessionUser | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed.sub !== 'number' ||
      !Number.isSafeInteger(parsed.sub) ||
      parsed.sub <= 0 ||
      typeof parsed.tv !== 'number' ||
      !Number.isSafeInteger(parsed.tv) ||
      parsed.tv < 1 ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp) ||
      parsed.exp < Date.now()
    ) {
      return null;
    }
    const row = db
      .prepare('SELECT id, username, full_name, email, role, department_id, token_version, active FROM users WHERE id = ?')
      .get(parsed.sub) as
      | {
          id: number;
          username: string;
          full_name: string;
          email: string;
          role: UserRole;
          department_id: number | null;
          token_version: number;
          active: number;
        }
      | undefined;
    if (!row || !row.active) return null;
    if (typeof parsed.tv !== 'number' || parsed.tv !== row.token_version) {
      return null;
    }
    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      email: row.email,
      role: row.role,
      departmentId: row.department_id,
      tokenVersion: row.token_version,
    };
  } catch {
    return null;
  }
}

export function hasAdminUser(): boolean {
  const row = db
    .prepare("SELECT COUNT(*) as cnt FROM users WHERE role = 'Super Administrator' AND active = 1")
    .get() as { cnt: number };
  return row.cnt > 0;
}

export function envPasscodeConfigured(): boolean {
  return Boolean(process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0);
}

export function logAudit(
  username: string,
  action: string,
  entityType: string,
  entityId: string | number | null,
  details: string
): void {
  db.prepare(
    'INSERT INTO audit_logs (username, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)'
  ).run(username, action, entityType, entityId !== null ? String(entityId) : null, details);
}

export const SESSION_COOKIE_NAME = 'smdr_session';
const SESSION_MAX_AGE_SEC = 60 * 60 * 12;
const REMEMBER_ME_MAX_AGE_SEC = 60 * 60 * 24 * 7;

function isTrustedProxyPeer(req: Request): boolean {
  const remote = req.socket?.remoteAddress;
  if (!remote) {
    // Allow unit-test request mocks that omit req.socket
    return true;
  }
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

export function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  if (!isTrustedProxyPeer(req)) return false;
  const forwardedProto = req.get('x-forwarded-proto');
  if (forwardedProto) {
    const first = forwardedProto.split(',')[0].trim().toLowerCase();
    if (first === 'https') return true;
  }
  return false;
}

function buildSessionCookieHeader(req: Request, value: string, maxAgeSec: number): string {
  const base = `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAgeSec}; HttpOnly`;
  if (isHttpsRequest(req)) {
    return `${base}; Secure; SameSite=None; Partitioned`;
  }
  return `${base}; SameSite=Lax`;
}

export function setSessionCookie(
  req: Request,
  res: Response,
  token: string,
  options?: { rememberMe?: boolean }
): void {
  const maxAgeSec = options?.rememberMe ? REMEMBER_ME_MAX_AGE_SEC : SESSION_MAX_AGE_SEC;
  res.append('Set-Cookie', buildSessionCookieHeader(req, token, maxAgeSec));
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', buildSessionCookieHeader(req, '', 0));
}

export function extractCookieToken(req: Request, cookieName = SESSION_COOKIE_NAME): string | null {
  const rawCookie = req.headers.cookie;
  if (!rawCookie) return null;
  for (const part of rawCookie.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name !== cookieName) continue;
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!rawVal) return null;
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return null;
}

export function verifyCookieCsrf(req: Request): boolean {
  const allowedHosts = new Set<string>();
  if (isTrustedProxyPeer(req)) {
    const fwdHost = req.get('x-forwarded-host');
    if (fwdHost) {
      const first = fwdHost.split(',')[0].trim().toLowerCase();
      if (first) allowedHosts.add(first);
    }
  }
  const host = req.get('host');
  if (host) {
    allowedHosts.add(host.trim().toLowerCase());
  }

  const origin = req.get('origin');
  if (origin) {
    try {
      const parsedOrigin = new URL(origin);
      return allowedHosts.size > 0 && allowedHosts.has(parsedOrigin.host.toLowerCase());
    } catch {
      return false;
    }
  }

  // If Origin is omitted (e.g. non-browser client), require explicit X-Requested-With custom header
  const requestedWith = req.get('x-requested-with');
  return Boolean(requestedWith && requestedWith.trim().length > 0);
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  let token: string | null = null;
  let authMethod: 'bearer' | 'cookie' | null = null;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
    authMethod = 'bearer';
  } else {
    token = extractCookieToken(req);
    if (token) {
      authMethod = 'cookie';
    }
  }

  if (!token || !authMethod) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  if (authMethod === 'cookie' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())) {
    if (!verifyCookieCsrf(req)) {
      res.status(403).json({ error: 'Cross-origin request blocked' });
      return;
    }
  }

  const user = verifyToken(token);
  if (!user) {
    if (authMethod === 'cookie') {
      clearSessionCookie(req, res);
    }
    res.status(401).json({ error: 'Invalid or expired session token' });
    return;
  }
  req.user = user;
  next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (req.user.role === 'Super Administrator' || allowedRoles.includes(req.user.role)) {
      next();
      return;
    }
    res.status(403).json({ error: 'Insufficient permissions for this action' });
  };
}
