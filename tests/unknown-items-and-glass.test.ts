import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const tempDir = vi.hoisted(() => {
  const dir = `/tmp/smdr-insight-unknown-items-${process.pid}-${Date.now()}`;
  process.env.SMDR_DATA_DIR = dir;
  return dir;
});

import { db, initSchema } from '../src/server/db.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';
import { ingestRawSmdrLine, smdrCollector } from '../src/server/smdr/collector.ts';
import { ACCENT_HEX_MAP, saveUiThemeSettings } from '../src/server/theme.ts';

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
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('Glass-only theme, single IDD template, clean default seed, and unknown items tagging', () => {
  it('defaults to clean production install, single IDD template, and forces glass design style', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevClean = process.env.SMDR_CLEAN_INSTALL;
    const prevSeedDemo = process.env.SMDR_SEED_DEMO;
    try {
      process.env.NODE_ENV = 'development';
      delete process.env.SMDR_CLEAN_INSTALL;
      delete process.env.SMDR_SEED_DEMO;
      initSchema();
      seedInitialData();
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevClean !== undefined) process.env.SMDR_CLEAN_INSTALL = prevClean;
      else delete process.env.SMDR_CLEAN_INSTALL;
      if (prevSeedDemo !== undefined) process.env.SMDR_SEED_DEMO = prevSeedDemo;
      else delete process.env.SMDR_SEED_DEMO;
    }

    const empCount = (db.prepare('SELECT COUNT(*) as c FROM employees').get() as { c: number }).c;
    const extCount = (db.prepare('SELECT COUNT(*) as c FROM extensions').get() as { c: number }).c;
    const nexusRows = (
      db.prepare("SELECT COUNT(*) as c FROM enterprises WHERE LOWER(COALESCE(name, '')) LIKE '%nexusmetro%'").get() as {
        c: number;
      }
    ).c;
    expect(empCount).toBe(0);
    expect(extCount).toBe(0);
    expect(nexusRows).toBe(0);

    const iddPatterns = db
      .prepare(
        "SELECT dp.rate_name, dp.pattern FROM digit_patterns dp JOIN rate_versions rv ON rv.id = dp.rate_version_id WHERE dp.call_type = 'IDD' ORDER BY rv.id ASC, dp.id ASC"
      )
      .all() as Array<{ rate_name: string; pattern: string }>;
    expect(iddPatterns).toHaveLength(2);
    expect(iddPatterns[0].rate_name).toBe('International IDD Standard');
    expect(iddPatterns[1].rate_name).toBe('Secondary IDD Standard');

    const saved = saveUiThemeSettings({ designStyle: 'solid' as unknown as 'glass', colorMode: 'dark' });
    expect(saved.designStyle).toBe('glass');
    expect(saved.colorMode).toBe('dark');
    expect(ACCENT_HEX_MAP.wood.hover).toBe('#633818');
  });

  it('detects unknown trunks & account codes (with LIKE escaping) and tags unknown extensions, trunks, and account codes inline', async () => {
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
          username: 'tagadmin',
          fullName: 'Tag Admin',
          email: 'tagadmin@example.com',
          password: 'TagAdminPass!2026',
          enterpriseName: 'Tag Corp',
          pbxLocation: 'HQ',
          pbxHomeAreaCode: '02',
          pbxIpAddress: '10.20.30.40',
          pbxSmdrPort: 1752,
          clearSampleCalls: true,
        }),
      });
      expect(bootRes.status).toBe(201);
      const { token } = (await bootRes.json()) as { token: string };
      const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

      // 0) Lightweight /sites endpoint requires auth and returns site list
      const unauthSitesRes = await fetch(`${baseUrl}/sites`);
      expect(unauthSitesRes.status).toBe(401);
      const sitesRes = await fetch(`${baseUrl}/sites`, { headers });
      expect(sitesRes.status).toBe(200);
      const sitesPayload = (await sitesRes.json()) as { sites: Array<{ id: number; name: string }> };
      expect(sitesPayload.sites.length).toBeGreaterThanOrEqual(1);

      const siteRow = db.prepare('SELECT id FROM sites ORDER BY id ASC LIMIT 1').get() as { id: number };
      const pbxRow = db.prepare('SELECT id FROM pbx_systems ORDER BY id ASC LIMIT 1').get() as { id: number };
      const periodRow = db.prepare('SELECT id FROM billing_periods ORDER BY id ASC LIMIT 1').get() as { id: number };

      // Insert an open-period call with unknown extension 4501, unknown trunk T901, unknown account code PRJ_100
      db.prepare(
        `INSERT INTO logical_calls (
           correlation_key, pbx_id, site_id, billing_period_id, started_at, ended_at, local_business_date,
           total_duration_sec, billable_duration_sec, direction, destination_type, outcome, billing_status,
           calling_party, called_party, extension_number, trunk_identifier, account_code,
           base_cost_centavos, subscriber_charge_centavos, tax_centavos
         ) VALUES (
           'tag-test-1', ?, ?, ?, '2026-12-01T08:00:00Z', '2026-12-01T08:02:00Z', '2026-12-01',
           120, 120, 'OUTBOUND', 'LOCAL', 'ANSWERED', 'RATED',
           '4501', '81234567', '4501', 'T901', 'PRJ_100',
           200, 250, 30
         )`
      ).run(pbxRow.id, siteRow.id, periodRow.id);

      // Register unknown extension 4501
      db.prepare(
        `INSERT INTO unknown_extensions (pbx_id, extension_number, first_seen_at, last_seen_at, total_call_count, assignment_status)
         VALUES (?, '4501', '2026-12-01T08:00:00Z', '2026-12-01T08:00:00Z', 1, 'unassigned')`
      ).run(pbxRow.id);

      // 1) Unknown trunks list + LIKE escaping
      const unkTrunksRes = await fetch(`${baseUrl}/calls/exceptions?view=unknown_trunks`, { headers });
      expect(unkTrunksRes.status).toBe(200);
      const unkTrunks = (await unkTrunksRes.json()) as {
        summary: { distinctTrunks: number; totalCalls: number };
        items: Array<{ trunkIdentifier: string; pbxId: number }>;
      };
      expect(unkTrunks.summary.distinctTrunks).toBe(1);
      expect(unkTrunks.items[0].trunkIdentifier).toBe('T901');

      const wildcardTrunkRes = await fetch(`${baseUrl}/calls/exceptions?view=unknown_trunks&search=%25`, { headers });
      const wildcardTrunk = (await wildcardTrunkRes.json()) as { items: unknown[] };
      expect(wildcardTrunk.items).toHaveLength(0);

      // 2) Unknown account codes list + LIKE escaping
      const unkCodesRes = await fetch(`${baseUrl}/calls/exceptions?view=unknown_account_codes`, { headers });
      expect(unkCodesRes.status).toBe(200);
      const unkCodes = (await unkCodesRes.json()) as {
        summary: { distinctCodes: number; totalCalls: number };
        items: Array<{ accountCode: string }>;
      };
      expect(unkCodes.summary.distinctCodes).toBe(1);
      expect(unkCodes.items[0].accountCode).toBe('PRJ_100');

      const underscoreMissRes = await fetch(`${baseUrl}/calls/exceptions?view=unknown_account_codes&search=PRJX100`, { headers });
      const underscoreMiss = (await underscoreMissRes.json()) as { items: unknown[] };
      expect(underscoreMiss.items).toHaveLength(0);

      // 3) Assign unknown extension with inline new employee + new department
      const assignExtRes = await fetch(`${baseUrl}/organization/unknown-extensions/assign`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pbxId: pbxRow.id,
          extensionNumber: '4501',
          newEmployee: {
            fullName: 'Juan Dela Cruz',
            newDepartmentName: 'Dispatch',
            newDepartmentDivision: 'Field Ops',
            siteId: siteRow.id,
          },
        }),
      });
      expect(assignExtRes.status).toBe(200);
      const assignExt = (await assignExtRes.json()) as {
        assigned: boolean;
        createdEmployee: boolean;
        createdDepartmentId: number | null;
        resolvedCallCount: number;
      };
      expect(assignExt.assigned).toBe(true);
      expect(assignExt.createdEmployee).toBe(true);
      expect(assignExt.createdDepartmentId).toBeGreaterThan(0);

      // 4) Tag unknown trunk with inline new trunk group & sync open call
      const assignTrunkRes = await fetch(`${baseUrl}/organization/unknown-trunks/assign`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pbxId: pbxRow.id,
          trunkIdentifier: 'T901',
          description: 'Primary Carrier Trunk',
          newTrunkGroup: {
            groupCode: 'TG-SIP-1',
            name: 'Carrier SIP Group',
            trunkType: 'public',
          },
        }),
      });
      expect(assignTrunkRes.status).toBe(201);
      const assignTrunk = (await assignTrunkRes.json()) as {
        assigned: boolean;
        trunkGroupId: number;
        createdTrunkGroup: boolean;
        syncedCalls: number;
      };
      expect(assignTrunk.createdTrunkGroup).toBe(true);
      expect(assignTrunk.syncedCalls).toBe(1);

      // Verify newly created trunk group has schema-valid transport ('UDP') and can be updated cleanly
      const tgRow = db
        .prepare('SELECT transport FROM trunk_groups WHERE id = ?')
        .get(assignTrunk.trunkGroupId) as { transport: string };
      expect(tgRow.transport).toBe('UDP');
      const updateTgRes = await fetch(`${baseUrl}/organization/trunk-groups/${assignTrunk.trunkGroupId}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          pbxId: pbxRow.id,
          groupCode: 'TG-SIP-1',
          name: 'Carrier SIP Group',
          trunkType: 'public',
          transport: tgRow.transport,
          channelCount: 30,
        }),
      });
      expect(updateTgRes.status).toBe(200);

      const unkTrunksAfter = (await (
        await fetch(`${baseUrl}/calls/exceptions?view=unknown_trunks`, { headers })
      ).json()) as { items: unknown[] };
      expect(unkTrunksAfter.items).toHaveLength(0);

      // 5) Tag unknown account code with inline new cost center + new department & sync open call
      const assignCodeRes = await fetch(`${baseUrl}/organization/unknown-account-codes/assign`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          code: 'PRJ_100',
          description: 'Client Project 100',
          billable: true,
          newCostCenter: {
            code: 'CC-PRJ100',
            name: 'Project 100 Center',
            newDepartmentName: 'Projects',
          },
        }),
      });
      expect(assignCodeRes.status).toBe(201);
      const assignCode = (await assignCodeRes.json()) as {
        assigned: boolean;
        costCenterId: number;
        createdCostCenter: boolean;
        createdDepartmentId: number | null;
        syncedCalls: number;
      };
      expect(assignCode.createdCostCenter).toBe(true);
      expect(assignCode.createdDepartmentId).toBeGreaterThan(0);
      expect(assignCode.syncedCalls).toBe(1);

      const updatedCall = db
        .prepare("SELECT trunk_group_id, cost_center_id, department_id FROM logical_calls WHERE correlation_key = 'tag-test-1'")
        .get() as { trunk_group_id: number | null; cost_center_id: number | null; department_id: number | null };
      expect(updatedCall.trunk_group_id).toBe(assignTrunk.trunkGroupId);
      expect(updatedCall.cost_center_id).toBe(assignCode.costCenterId);
      expect(updatedCall.department_id).not.toBeNull();

      const unkCodesAfter = (await (
        await fetch(`${baseUrl}/calls/exceptions?view=unknown_account_codes`, { headers })
      ).json()) as { items: unknown[] };
      expect(unkCodesAfter.items).toHaveLength(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects ingestRawSmdrLine for unknown PBX IDs without creating orphan spool files', () => {
    const missingPbxId = 999999;
    const orphanSpoolPath = path.join(tempDir, 'spool', `pbx_${missingPbxId}.spool`);
    expect(() => ingestRawSmdrLine(missingPbxId, ' 12/05 14:22:00 TEST')).toThrow(
      `PBX controller #${missingPbxId} not found`
    );
    expect(fs.existsSync(orphanSpoolPath)).toBe(false);
  });
});
