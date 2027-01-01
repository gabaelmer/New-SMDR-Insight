import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const TEST_SESSION_SECRET = 'test-session-secret-pass69-0123456789';

const tempDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-insight-micas-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  process.env.SMDR_SESSION_SECRET = 'test-session-secret-pass69-0123456789';
  return dir;
});

import { apiFetch } from '../src/lib/api.ts';
import { signToken, verifyToken } from '../src/server/auth.ts';
import { db, initSchema } from '../src/server/db.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { smdrCollector } from '../src/server/smdr/collector.ts';
import { DEFAULT_UI_THEME, getUiThemeSettings } from '../src/server/theme.ts';

afterAll(() => {
  try {
    smdrCollector.stopAll();
  } catch {
    // ignore
  }
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('MiCAS frontend design assets & shell resilience integration', () => {
  it('bundles all accent SVG textures while preserving sidebar design and glass styling', () => {
    for (const file of [
      'public/wood-grain.svg',
      'public/accents/teal.svg',
      'public/accents/sky.svg',
      'public/accents/purple.svg',
      'public/accents/emerald.svg',
      'public/accents/burgundy.svg',
    ]) {
      expect(fs.existsSync(path.resolve(file))).toBe(true);
    }

    const css = fs.readFileSync(path.resolve('src/index.css'), 'utf8');
    // Retained sidebar & glass styling tokens
    expect(css).toContain('.glass-sidebar');
    expect(css).toContain('.nav-category-capsule');
    expect(css).toContain('.brand-footer-capsule');
    expect(css).toContain('.glass-panel');
    // Added MiCAS-inspired accent pattern & toast styles
    expect(css).toContain('--accent-pattern');
    expect(css).toContain('[data-swatch="wood"]');
    expect(css).toContain('.ui-toast-item');
    expect(css).toContain('#f4f7fa');
    expect(css).toContain('#030a24');

    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    expect(appSrc).toContain('ToastProvider');
    expect(appSrc).toContain('ViewErrorBoundary');
    expect(appSrc).toContain('<AppSidebar');
  });

  it('serves GET /api/v1/accounting/volume-trends with validation, department RBAC, and exact hourly splits', async () => {
    initSchema();
    seedInitialData();

    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    try {
      const bootRes = await fetch(`${baseUrl}/auth/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'micasadmin',
          fullName: 'MiCAS Admin',
          email: 'micas@example.com',
          password: 'MiCASAdminPass!2026',
          enterpriseName: 'MiCAS Test Corp',
          pbxLocation: 'HQ',
          pbxHomeAreaCode: '02',
          pbxIpAddress: '10.10.20.30',
          pbxSmdrPort: 1752,
          clearSampleCalls: true,
        }),
      });
      expect(bootRes.status).toBe(201);
      const { token } = (await bootRes.json()) as { token: string };
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

      // Requires authentication
      expect((await fetch(`${baseUrl}/accounting/volume-trends`)).status).toBe(401);
      // Rejects invalid metric / periodId
      expect((await fetch(`${baseUrl}/accounting/volume-trends?metric=bogus`, { headers })).status).toBe(400);
      expect((await fetch(`${baseUrl}/accounting/volume-trends?periodId=abc`, { headers })).status).toBe(400);

      const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
      const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
      const periodRow = db.prepare('SELECT id, period_code, start_date, end_date FROM billing_periods ORDER BY id ASC LIMIT 1').get() as {
        id: number;
        period_code: string;
        start_date: string;
        end_date: string;
      };

      const deptA = Number(
        db.prepare('INSERT INTO departments (name, division, site_id) VALUES (?, ?, ?)').run('Sales', 'Commercial', siteRow.id)
          .lastInsertRowid
      );
      const deptB = Number(
        db.prepare('INSERT INTO departments (name, division, site_id) VALUES (?, ?, ?)').run('Support', 'Operations', siteRow.id)
          .lastInsertRowid
      );

      // Call 1: Sales, ext 3001, 02:00 UTC = 10:00 Asia/Manila, billable 60s, charge 500 centavos
      db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, billing_period_id, started_at, ended_at, local_business_date,
          total_duration_sec, billable_duration_sec, direction, destination_type, outcome, billing_status,
          calling_party, called_party, extension_number, department_id,
          base_cost_centavos, subscriber_charge_centavos, tax_centavos
        ) VALUES (
          'vt-1', ?, ?, ?, '2026-12-05T02:00:00Z', '2026-12-05T02:01:00Z', '2026-12-05',
          60, 60, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED',
          '3001', '09171234567', '3001', ?, 400, 500, 60
        )`
      ).run(pbxRow.id, siteRow.id, periodRow.id, deptA);

      // Call 2: Support, ext 3002, 06:00 UTC = 14:00 Asia/Manila, non-billable 300s, charge 0
      db.prepare(
        `INSERT INTO logical_calls (
          correlation_key, pbx_id, site_id, billing_period_id, started_at, ended_at, local_business_date,
          total_duration_sec, billable_duration_sec, direction, destination_type, outcome, billing_status,
          calling_party, called_party, extension_number, department_id,
          base_cost_centavos, subscriber_charge_centavos, tax_centavos
        ) VALUES (
          'vt-2', ?, ?, ?, '2026-12-05T06:00:00Z', '2026-12-05T06:05:00Z', '2026-12-05',
          300, 0, 'INTERNAL', 'INTERNAL', 'ANSWERED', 'ZERO_RATED',
          '3002', '3003', '3002', ?, 0, 0, 0
        )`
      ).run(pbxRow.id, siteRow.id, periodRow.id, deptB);

      // Metric = charge -> peak hour should be 10:00 Manila (hour 10), busiest extension 3001
      const chargeRes = await fetch(
        `${baseUrl}/accounting/volume-trends?periodId=${periodRow.id}&metric=charge`,
        { headers }
      );
      expect(chargeRes.status).toBe(200);
      const chargeData = (await chargeRes.json()) as {
        summary: {
          totalCalls: number;
          billableCalls: number;
          billableDurationSec: number;
          nonBillableDurationSec: number;
          subscriberChargeCentavos: number;
          peakHour: number;
          busiestExtension: string;
        };
        hourly: Array<{ hour: number; totalCalls: number }>;
      };
      expect(chargeData.summary.totalCalls).toBe(2);
      expect(chargeData.summary.billableCalls).toBe(1);
      expect(chargeData.summary.billableDurationSec).toBe(60);
      expect(chargeData.summary.nonBillableDurationSec).toBe(300);
      expect(chargeData.summary.subscriberChargeCentavos).toBe(500);
      expect(chargeData.summary.peakHour).toBe(10);
      expect(chargeData.summary.busiestExtension).toBe('3001');

      // Metric = minutes -> peak hour should be 14:00 Manila (hour 14), busiest extension 3002
      const minRes = await fetch(
        `${baseUrl}/accounting/volume-trends?periodId=${periodRow.id}&metric=minutes`,
        { headers }
      );
      expect(minRes.status).toBe(200);
      const minData = (await minRes.json()) as { summary: { peakHour: number; busiestExtension: string } };
      expect(minData.summary.peakHour).toBe(14);
      expect(minData.summary.busiestExtension).toBe('3002');

      // Create Department Manager scoped to deptA and confirm cross-department request returns 403
      const createUserRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          username: 'salesmgr',
          fullName: 'Sales Manager',
          email: 'sales@example.com',
          password: 'SalesManagerPass!2026',
          role: 'Department Manager',
          departmentId: deptA,
        }),
      });
      expect(createUserRes.status).toBe(201);
      const loginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'salesmgr', password: 'SalesManagerPass!2026' }),
      });
      expect(loginRes.status).toBe(200);
      const viewerToken = ((await loginRes.json()) as { token: string }).token;
      const viewerHeaders = { Authorization: `Bearer ${viewerToken}` };

      const forbiddenRes = await fetch(
        `${baseUrl}/accounting/volume-trends?periodId=${periodRow.id}&departmentId=${deptB}`,
        { headers: viewerHeaders }
      );
      expect(forbiddenRes.status).toBe(403);

      const scopedRes = await fetch(
        `${baseUrl}/accounting/volume-trends?periodId=${periodRow.id}`,
        { headers: viewerHeaders }
      );
      expect(scopedRes.status).toBe(200);
      const scopedData = (await scopedRes.json()) as { summary: { totalCalls: number; busiestExtension: string } };
      expect(scopedData.summary.totalCalls).toBe(1);
      expect(scopedData.summary.busiestExtension).toBe('3001');

      // Department-assigned Billing Administrator is also scoped to their assigned department
      const createBillingRes = await fetch(`${baseUrl}/admin/users`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          username: 'deptbilling',
          fullName: 'Dept Billing Admin',
          email: 'deptbilling@example.com',
          password: 'DeptBillingPass!2026',
          role: 'Billing Administrator',
          departmentId: deptB,
        }),
      });
      expect(createBillingRes.status).toBe(201);
      const billingLoginRes = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'deptbilling', password: 'DeptBillingPass!2026' }),
      });
      expect(billingLoginRes.status).toBe(200);
      const billingToken = ((await billingLoginRes.json()) as { token: string }).token;
      const billingHeaders = { Authorization: `Bearer ${billingToken}` };

      expect(
        (
          await fetch(`${baseUrl}/accounting/volume-trends?periodId=${periodRow.id}&departmentId=${deptA}`, {
            headers: billingHeaders,
          })
        ).status
      ).toBe(403);
      const billingScopedRes = await fetch(`${baseUrl}/accounting/volume-trends?periodId=${periodRow.id}`, {
        headers: billingHeaders,
      });
      expect(billingScopedRes.status).toBe(200);
      const billingScopedData = (await billingScopedRes.json()) as {
        summary: { totalCalls: number; busiestExtension: string };
      };
      expect(billingScopedData.summary.totalCalls).toBe(1);
      expect(billingScopedData.summary.busiestExtension).toBe('3002');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('enforces Pass 68 RBAC prop forwarding, drill-down precision, accessibility, and stale-state fixes', () => {
    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    expect(appSrc).toContain('userDepartmentId={user.departmentId}');

    const acctSrc = fs.readFileSync(path.resolve('src/views/AccountingTariffsView.tsx'), 'utf8');
    expect(acctSrc).toContain('userDepartmentId?: number | null;');
    expect(acctSrc).toContain('userDepartmentId={userDepartmentId}');

    const trendsSrc = fs.readFileSync(path.resolve('src/components/CallVolumeTrendsPanel.tsx'), 'utf8');
    expect(trendsSrc).toContain("role === 'Billing Administrator' && departmentId != null");
    expect(trendsSrc).toContain("departmentId: isUnassignedDept ? 'unassigned' : deptObj?.id");
    expect(trendsSrc).toContain("searchField: hasSpecificExt ? 'ext' : undefined");
    expect(trendsSrc).toContain("searchOp: hasSpecificExt ? 'exact' : undefined");
    expect(trendsSrc).toContain('aria-pressed={isSelected}');
    expect(trendsSrc).toContain('aria-busy={loading}');
    expect(trendsSrc).toContain('setRetryTick((n) => n + 1)');
    expect(trendsSrc).toContain('Show all ${extensions.length.toLocaleString()}');
    expect(trendsSrc).toContain('extSelection.periodId === periodId && extSelection.departmentFilter === departmentFilter');

    const toastSrc = fs.readFileSync(path.resolve('src/components/ui/ToastRegion.tsx'), 'utf8');
    expect(toastSrc).toMatch(/role="region"\s+aria-label="Notifications"/);
    expect(toastSrc).not.toContain('aria-live="polite"');

    const pbxSrc = fs.readFileSync(path.resolve('src/views/PbxOrganizationView.tsx'), 'utf8');
    expect(pbxSrc).toContain('if (!cancelled) setTestResult(null);');
  });

  it('rejects malformed sub and tv claims in verifyToken even with a valid HMAC signature (F-341)', () => {
    initSchema();
    seedInitialData();
    const adminRow = db
      .prepare("SELECT id, username, full_name, email, role, department_id, token_version FROM users WHERE role = 'Super Administrator' AND active = 1 LIMIT 1")
      .get() as {
      id: number;
      username: string;
      full_name: string;
      email: string;
      role: 'Super Administrator';
      department_id: number | null;
      token_version: number;
    };
    expect(adminRow).toBeTruthy();

    const makeSigned = (payloadObj: Record<string, unknown>) => {
      const payload = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
      const sig = crypto
        .createHmac('sha256', TEST_SESSION_SECRET)
        .update(payload)
        .digest('base64url');
      return `${payload}.${sig}`;
    };

    const exp = Date.now() + 60_000;
    expect(verifyToken(makeSigned({ sub: 0, tv: adminRow.token_version, exp }))).toBeNull();
    expect(verifyToken(makeSigned({ sub: -1, tv: adminRow.token_version, exp }))).toBeNull();
    expect(verifyToken(makeSigned({ sub: 1.5, tv: adminRow.token_version, exp }))).toBeNull();
    expect(verifyToken(makeSigned({ sub: String(adminRow.id), tv: adminRow.token_version, exp }))).toBeNull();
    expect(verifyToken(makeSigned({ sub: adminRow.id, tv: 0, exp }))).toBeNull();
    expect(verifyToken(makeSigned({ sub: adminRow.id, tv: 1.5, exp }))).toBeNull();
    expect(verifyToken(makeSigned({ sub: adminRow.id, exp }))).toBeNull();

    const validToken = signToken({
      id: adminRow.id,
      username: adminRow.username,
      fullName: adminRow.full_name,
      email: adminRow.email,
      role: adminRow.role,
      departmentId: adminRow.department_id,
      tokenVersion: adminRow.token_version,
    });
    expect(verifyToken(validToken)?.id).toBe(adminRow.id);
  });

  it('handles 204, 205, and content-length 0 responses in apiFetch without calling res.json (F-342)', async () => {
    const originalFetch = globalThis.fetch;
    try {
      for (const status of [204, 205]) {
        const jsonSpy = vi.fn().mockRejectedValue(new Error('should not parse body'));
        globalThis.fetch = vi.fn().mockResolvedValue({
          ok: true,
          status,
          headers: new Headers(),
          json: jsonSpy,
        } as unknown as Response);
        const result = await apiFetch('/api/v1/noop');
        expect(result).toBeUndefined();
        expect(jsonSpy).not.toHaveBeenCalled();
      }

      const zeroLenJsonSpy = vi.fn().mockRejectedValue(new Error('should not parse body'));
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '0' }),
        json: zeroLenJsonSpy,
      } as unknown as Response);
      expect(await apiFetch('/api/v1/empty')).toBeUndefined();
      expect(zeroLenJsonSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('enforces Pass 69 UI, timer, state, touch-target, and restore-guard regressions (F-337–F-344)', () => {
    const toastSrc = fs.readFileSync(path.resolve('src/components/ui/ToastRegion.tsx'), 'utf8');
    expect(toastSrc).toContain('onMouseEnter={onPause}');
    expect(toastSrc).toContain('onFocusCapture={onPause}');
    expect(toastSrc).toContain('onBlurCapture={handleBlurCapture}');
    expect(toastSrc).toContain('timerMetaRef');
    expect(toastSrc).toContain('min-w-[32px] min-h-[32px] sm:min-w-[24px] sm:min-h-[24px]');

    const reconSrc = fs.readFileSync(path.resolve('src/components/CarrierReconciliationPanel.tsx'), 'utf8');
    expect(reconSrc).toContain('if (isSameSelected && isDefaultQuery)');
    expect(reconSrc).toContain('if (selectedBatchId === batchId) {\n        setDetail(null);\n      }');

    const deliverySrc = fs.readFileSync(path.resolve('src/components/DeliverySettingsPanel.tsx'), 'utf8');
    const loadDeliveriesBlock = deliverySrc.slice(
      deliverySrc.indexOf('const loadDeliveries ='),
      deliverySrc.indexOf('useEffect(() => {\n    if (showConfig || showHistory)')
    );
    expect(loadDeliveriesBlock).not.toContain("setErrorMsg('')");
    expect(deliverySrc).toContain('res.delivery?.last_error?.trim()');
    expect(deliverySrc).toContain("'queued for automatic retry'");

    const auditSrc = fs.readFileSync(path.resolve('src/views/AuditLogsView.tsx'), 'utf8');
    expect(auditSrc).toContain('loadSeqRef.current += 1;');
    expect(auditSrc).toContain('if (!invalidDateRangeRef.current)');
    expect(auditSrc).toContain('aria-busy={loading}');

    const routesSrc = fs.readFileSync(path.resolve('src/server/routes.ts'), 'utf8');
    const retryRouteStart = routesSrc.indexOf("'/notifications/deliveries/:id/retry'");
    const retryRouteBlock = routesSrc.slice(retryRouteStart, retryRouteStart + 500);
    expect(retryRouteBlock).toContain('if (isDatabaseRestoreInProgress())');
    expect(retryRouteBlock).toContain('res.status(503)');

    const pwdSrc = fs.readFileSync(path.resolve('src/components/ChangePasswordModal.tsx'), 'utf8');
    expect(pwdSrc).toContain('min-w-[36px] min-h-[36px] sm:min-w-[28px] sm:min-h-[28px]');
  });

  it('falls back to default glass blur and tint when stored numeric theme settings are blank (F-350)', () => {
    initSchema();
    const upsert = db.prepare(
      "INSERT OR REPLACE INTO system_settings (key, value, updated_at) VALUES (?, ?, datetime('now'))"
    );
    upsert.run('ui_glass_blur', '   ');
    upsert.run('ui_glass_tint', '');
    const theme = getUiThemeSettings();
    expect(theme.glassBlurPx).toBe(DEFAULT_UI_THEME.glassBlurPx);
    expect(theme.glassTintPct).toBe(DEFAULT_UI_THEME.glassTintPct);

    upsert.run('ui_glass_blur', '24');
    upsert.run('ui_glass_tint', '80');
    const updated = getUiThemeSettings();
    expect(updated.glassBlurPx).toBe(24);
    expect(updated.glassTintPct).toBe(80);
  });

  it('enforces Pass 70 restore guards, commissioning ref sync, drawer retry, and touch targets (F-345–F-349)', () => {
    const routesSrc = fs.readFileSync(path.resolve('src/server/routes.ts'), 'utf8');
    const replayStart = routesSrc.indexOf("apiRouter.post('/smdr/replay'");
    expect(routesSrc.slice(replayStart, replayStart + 300)).toContain('if (isDatabaseRestoreInProgress())');
    const heldStart = routesSrc.indexOf("apiRouter.post('/smdr/locked-held/:id/reprocess'");
    expect(routesSrc.slice(heldStart, heldStart + 350)).toContain('if (isDatabaseRestoreInProgress())');

    const schedSrc = fs.readFileSync(path.resolve('src/server/reportScheduler.ts'), 'utf8');
    const runNowStart = schedSrc.indexOf('export async function runReportScheduleNow(');
    expect(schedSrc.slice(runNowStart, runNowStart + 450)).toContain('if (isDatabaseRestoreInProgress())');

    const adminSrc = fs.readFileSync(path.resolve('src/views/AdminLinuxView.tsx'), 'utf8');
    expect(adminSrc).toContain('const commissioningRef = useRef(commissioning);');
    expect(adminSrc).toContain('const previousCommissioning = commissioningRef.current;');
    expect(adminSrc).toContain('role="status"');

    const drawerSrc = fs.readFileSync(path.resolve('src/components/CallDetailDrawer.tsx'), 'utf8');
    expect(drawerSrc).toContain('setRetryTick((n) => n + 1)');
    expect(drawerSrc).toContain('[callId, initialTab, retryTick]');

    const confirmSrc = fs.readFileSync(path.resolve('src/components/ConfirmDialog.tsx'), 'utf8');
    expect(confirmSrc).toContain('min-w-[36px] min-h-[36px] sm:min-w-[28px] sm:min-h-[28px]');

    const noticeSrc = fs.readFileSync(path.resolve('src/components/Notice.tsx'), 'utf8');
    expect(noticeSrc).toContain('min-w-[36px] min-h-[36px] sm:min-w-[28px] sm:min-h-[28px]');
  });
});
