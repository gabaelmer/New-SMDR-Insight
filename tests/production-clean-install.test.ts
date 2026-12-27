import express from 'express';
import fs from 'fs';
import http from 'http';
import { afterAll, describe, expect, it, vi } from 'vitest';

const cleanDataDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-insight-clean-install-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { db, initSchema } from '../src/server/db.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { smdrCollector } from '../src/server/smdr/collector.ts';

afterAll(() => {
  try {
    smdrCollector.stopAll();
  } catch {
    // Ignore stop errors
  }
  try {
    db.close();
  } catch {
    // Ignore close errors
  }
  fs.rmSync(cleanDataDir, { recursive: true, force: true });
});

describe('Brand-New Production Install Clean Seeding', () => {
  it('starts with empty Departments, Cost Centers, Employees, Extensions, Trunks, Account Codes, and Call records while retaining catalogs & full configurability', async () => {
    initSchema();
    seedInitialData({ cleanProduction: true });

    const countOf = (table: string) => (db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }).c;

    // Organization & operational directory tables start empty
    expect(countOf('departments')).toBe(0);
    expect(countOf('cost_centers')).toBe(0);
    expect(countOf('employees')).toBe(0);
    expect(countOf('extensions')).toBe(0);
    expect(countOf('extension_assignments')).toBe(0);
    expect(countOf('trunk_groups')).toBe(0);
    expect(countOf('trunks')).toBe(0);
    expect(countOf('account_codes')).toBe(0);
    expect(countOf('logical_calls')).toBe(0);
    expect(countOf('call_legs')).toBe(0);
    expect(countOf('raw_smdr_records')).toBe(0);
    expect(countOf('report_schedules')).toBe(0);

    // Essential baseline infrastructure & rating catalogs are seeded
    expect(countOf('sites')).toBe(1);
    expect(countOf('pbx_systems')).toBe(1);
    const initialPbx = db.prepare('SELECT name, ip_address, smdr_port FROM pbx_systems LIMIT 1').get() as {
      name: string;
      ip_address: string;
      smdr_port: number;
    };
    expect(initialPbx.ip_address).toBe('192.168.10.10');
    expect(initialPbx.smdr_port).toBe(1752);
    expect(countOf('parser_profiles')).toBeGreaterThan(0);
    expect(countOf('area_codes')).toBeGreaterThan(0);
    expect(countOf('tariff_plans')).toBeGreaterThan(0);
    expect(countOf('rate_versions')).toBeGreaterThan(0);
    expect(countOf('digit_patterns')).toBeGreaterThan(0);
    expect(countOf('alert_rules')).toBeGreaterThan(0);
    expect(countOf('billing_periods')).toBe(1);

    const enterprise = db.prepare('SELECT commissioned FROM enterprises LIMIT 1').get() as { commissioned: number };
    expect(enterprise.commissioned).toBe(0);

    // Mount Express router to verify bootstrapping & full configurability on top of clean install
    const app = express();
    app.use(express.json());
    app.use('/api/v1', apiRouter);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}/api/v1`;

    try {
      // Fresh uncommissioned install must present blank company name and MiVB location for setup
      const preStatusRes = await fetch(`${baseUrl}/auth/status`);
      expect(preStatusRes.status).toBe(200);
      const preStatus = (await preStatusRes.json()) as {
        needsBootstrap: boolean;
        enterpriseName: string;
        pbxLocation: string;
        pbxIpAddress: string;
        pbxSmdrPort: number;
      };
      expect(preStatus.needsBootstrap).toBe(true);
      expect(preStatus.enterpriseName).toBe('');
      expect(preStatus.pbxLocation).toBe('');
      expect(preStatus.pbxIpAddress).toBe('192.168.10.10');
      expect(preStatus.pbxSmdrPort).toBe(1752);

      // Reject invalid bootstrap details with a field-specific message
      const badBootRes = await fetch(`${baseUrl}/auth/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'rootadmin',
          fullName: 'Root Super Admin',
          email: 'not-an-email',
          password: 'ProductionPass!2026',
        }),
      });
      expect(badBootRes.status).toBe(400);
      const badBootJson = (await badBootRes.json()) as { error: string };
      expect(badBootJson.error).toBe('Please enter a valid email address.');

      // Bootstrap first Super Administrator
      const bootRes = await fetch(`${baseUrl}/auth/bootstrap`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'rootadmin',
          fullName: 'Root Super Admin',
          email: 'root@company.ph',
          password: 'ProductionPass!2026',
          enterpriseName: 'Production Corp',
          pbxLocation: 'Manila HQ',
          pbxHomeAreaCode: '02',
          pbxIpAddress: '10.10.10.20',
          pbxSmdrPort: 1752,
          clearSampleCalls: true,
        }),
      });
      expect(bootRes.status).toBe(201);
      const bootJson = (await bootRes.json()) as { token: string; user: { role: string } };
      expect(bootJson.user.role).toBe('Super Administrator');

      const postStatusRes = await fetch(`${baseUrl}/auth/status`);
      expect(postStatusRes.status).toBe(200);
      const postStatus = (await postStatusRes.json()) as {
        needsBootstrap: boolean;
        enterpriseName: string;
        pbxLocation?: string;
        pbxHomeAreaCode?: string;
        areaCodes?: unknown;
      };
      expect(postStatus.needsBootstrap).toBe(false);
      expect(postStatus.enterpriseName).toBe('Production Corp');
      expect(postStatus.pbxLocation).toBeUndefined();
      expect(postStatus.pbxHomeAreaCode).toBeUndefined();
      expect(postStatus.areaCodes).toBeUndefined();

      const headers = {
        Authorization: `Bearer ${bootJson.token}`,
        'Content-Type': 'application/json',
      };

      const emptyDash = (await (await fetch(`${baseUrl}/dashboard/summary`, { headers })).json()) as {
        kpis: {
          totalCalls: number;
          outboundCalls: number;
          inboundCalls: number;
          internalCalls: number;
          unansweredCalls: number;
          unratedCalls: number;
          totalDurationSec: number;
        };
      };
      expect(emptyDash.kpis.totalCalls).toBe(0);
      expect(emptyDash.kpis.outboundCalls).toBe(0);
      expect(emptyDash.kpis.inboundCalls).toBe(0);
      expect(emptyDash.kpis.internalCalls).toBe(0);
      expect(emptyDash.kpis.unansweredCalls).toBe(0);
      expect(emptyDash.kpis.unratedCalls).toBe(0);
      expect(emptyDash.kpis.totalDurationSec).toBe(0);

      const emptyOverviewRes = await fetch(`${baseUrl}/admin/overview`, { headers });
      expect(emptyOverviewRes.status).toBe(200);

      const orgEmpty = (await (await fetch(`${baseUrl}/organization`, { headers })).json()) as {
        sites: Array<{ id: number }>;
        departments: unknown[];
        costCenters: unknown[];
        employees: unknown[];
        extensions: unknown[];
        trunkGroups: unknown[];
        trunks: unknown[];
        accountCodes: unknown[];
      };
      expect(orgEmpty.sites).toHaveLength(1);
      expect(orgEmpty.departments).toHaveLength(0);
      expect(orgEmpty.costCenters).toHaveLength(0);
      expect(orgEmpty.employees).toHaveLength(0);
      expect(orgEmpty.extensions).toHaveLength(0);
      expect(orgEmpty.trunkGroups).toHaveLength(0);
      expect(orgEmpty.trunks).toHaveLength(0);
      expect(orgEmpty.accountCodes).toHaveLength(0);

      // Configure Department + Cost Center + Employee + Extension from empty state
      const siteId = orgEmpty.sites[0].id;
      const pbxRow = db.prepare('SELECT id, name, ip_address FROM pbx_systems ORDER BY id LIMIT 1').get() as {
        id: number;
        name: string;
        ip_address: string;
      };
      expect(pbxRow.ip_address).toBe('10.10.10.20');
      expect(pbxRow.name).toBe('Manila HQ MiVB');

      const deptRes = await fetch(`${baseUrl}/organization/departments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          siteId,
          name: 'Finance',
          division: 'Corporate',
          costCenterCode: 'CC-FIN',
        }),
      });
      expect(deptRes.status).toBe(201);
      const { id: deptId } = (await deptRes.json()) as { id: number };

      const empRes = await fetch(`${baseUrl}/organization/employees`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          employeeCode: 'EMP-001',
          fullName: 'Elena Cruz',
          email: 'elena@company.ph',
          departmentId: deptId,
          siteId,
          pbxId: pbxRow.id,
          extensionNumber: '3001',
        }),
      });
      expect(empRes.status).toBe(201);

      const tgRes = await fetch(`${baseUrl}/organization/trunk-groups`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pbxId: pbxRow.id,
          groupCode: 'SIP-01',
          name: 'Primary Carrier SIP',
          trunkType: 'public',
          sipHost: '10.10.250.5:5060',
          channelCount: 60,
          transport: 'UDP',
        }),
      });
      expect(tgRes.status).toBe(201);
      const { id: tgId } = (await tgRes.json()) as { id: number };

      const trunkRes = await fetch(`${baseUrl}/organization/trunks`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pbxId: pbxRow.id,
          trunkGroupId: tgId,
          trunkIdentifier: 'T001',
          description: 'SIP Channel 1',
        }),
      });
      expect(trunkRes.status).toBe(201);

      const orgAfter = (await (await fetch(`${baseUrl}/organization`, { headers })).json()) as {
        departments: Array<{ id: number }>;
        costCenters: Array<{ id: number }>;
        employees: Array<{ id: number }>;
        extensions: Array<{ extension_number: string; assigned_employee: string | null }>;
        trunks: Array<{ trunk_identifier: string; trunk_group_id: number | null }>;
      };
      expect(orgAfter.departments).toHaveLength(1);
      expect(orgAfter.costCenters).toHaveLength(1);
      expect(orgAfter.employees).toHaveLength(1);
      expect(orgAfter.extensions).toHaveLength(1);
      expect(orgAfter.extensions[0].assigned_employee).toBe('Elena Cruz');
      expect(orgAfter.trunks).toHaveLength(1);
      expect(orgAfter.trunks[0].trunk_group_id).toBe(tgId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
