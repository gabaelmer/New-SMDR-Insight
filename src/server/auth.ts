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
const loginFailures = new Map<string, number[]>();

function pruneLoginWindow(timestamps: number[], now: number): number[] {
  return timestamps.filter((ts) => now - ts < LOGIN_WINDOW_MS);
}

export function checkLoginRateLimit(
  clientIp: string,
  username: string,
  now = Date.now()
): { allowed: boolean; retryAfterSec: number } {
  const key = `${clientIp}|${username.trim().toLowerCase()}`;
  const recent = pruneLoginWindow(loginFailures.get(key) ?? [], now);
  if (recent.length === 0) {
    loginFailures.delete(key);
    return { allowed: true, retryAfterSec: 0 };
  }
  loginFailures.set(key, recent);
  if (recent.length >= LOGIN_MAX_FAILURES) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + LOGIN_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordLoginFailure(clientIp: string, username: string, now = Date.now()): void {
  const key = `${clientIp}|${username.trim().toLowerCase()}`;
  const recent = pruneLoginWindow(loginFailures.get(key) ?? [], now);
  recent.push(now);
  loginFailures.set(key, recent);

  // Prevent unbounded growth on distributed probes
  if (loginFailures.size > 2000) {
    for (const [k, tsList] of loginFailures.entries()) {
      if (pruneLoginWindow(tsList, now).length === 0) {
        loginFailures.delete(k);
      }
    }
  }
}

export function clearLoginFailures(clientIp: string, username: string): void {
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

export function signToken(user: SessionUser): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      username: user.username,
      role: user.role,
      exp: Date.now() + 1000 * 60 * 60 * 12,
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
    if (!parsed || typeof parsed.sub !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    const row = db
      .prepare('SELECT id, username, full_name, email, role, department_id, active FROM users WHERE id = ?')
      .get(parsed.sub) as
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
    if (!row || !row.active) return null;
    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      email: row.email,
      role: row.role,
      departmentId: row.department_id,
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

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const token = authHeader.slice(7).trim();
  const user = verifyToken(token);
  if (!user) {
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
