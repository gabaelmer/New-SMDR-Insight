import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const tempRoot = vi.hoisted(() => {
  const root = process.getBuiltinModule('fs').mkdtempSync('/tmp/smdr-recon-');
  process.env.SMDR_DATA_DIR = root;
  return root;
});

import { hashPassword, signToken } from '../src/server/auth.ts';
import { db, DB_PATH, initSchema } from '../src/server/db.ts';
import {
  detectColumnMapping,
  exportReconciliationCsv,
  normalizeDialedDigits,
  numbersMatch,
  parseAmountCentavos,
  parseCsvTable,
  parseDurationSeconds,
  parseInvoiceDate,
  runCarrierReconciliation,
} from '../src/server/reconciliation.ts';
import { apiRouter } from '../src/server/routes.ts';
import { seedInitialData } from '../src/server/seed.ts';

let server: http.Server;
let baseUrl = '';
let billingToken = '';
let auditorToken = '';
let viewerToken = '';
let pbxId = 0;
let siteId = 0;

function insertOutboundCall(opts: {
  key: string;
  date: string;
  number: string;
  durationSec: number;
  baseCostCentavos: number;
  billingPeriodId?: number | null;
}): number {
  const res = db
    .prepare(
      `INSERT INTO logical_calls (
        correlation_key, pbx_id, site_id, started_at, ended_at, local_business_date,
        total_duration_sec, billable_duration_sec, direction, destination_type, outcome,
        billing_status, calling_party, called_party, dialed_digits, normalized_number,
        base_cost_centavos, subscriber_charge_centavos, billing_period_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OUTBOUND', 'MOBILE', 'ANSWERED', 'RATED', '1001', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      opts.key,
      pbxId,
      siteId,
      `${opts.date}T09:00:00Z`,
      `${opts.date}T09:05:00Z`,
      opts.date,
      opts.durationSec,
      opts.durationSec,
      opts.number,
      opts.number,
      opts.number,
      opts.baseCostCentavos,
      Math.round(opts.baseCostCentavos * 1.15),
      opts.billingPeriodId ?? null
    );
  return Number(res.lastInsertRowid);
}

beforeAll(async () => {
  expect(DB_PATH).toBe(`${tempRoot}/smdr-insight.db`);
  initSchema();
  seedInitialData({ cleanProduction: true });

  const pbx = db.prepare('SELECT id, site_id FROM pbx_systems LIMIT 1').get() as { id: number; site_id: number };
  pbxId = pbx.id;
  siteId = pbx.site_id;

  const pwHash = hashPassword('ValidPass123!');
  const insertUser = db.prepare(
    'INSERT INTO users (username, full_name, email, role, password_hash, active) VALUES (?, ?, ?, ?, ?, 1)'
  );
  const billingId = Number(
    insertUser.run('recon_billing', 'Recon Billing', 'billing@example.com', 'Billing Administrator', pwHash)
      .lastInsertRowid
  );
  const auditorId = Number(
    insertUser.run('recon_auditor', 'Recon Auditor', 'auditor@example.com', 'Auditor', pwHash).lastInsertRowid
  );
  const viewerId = Number(
    insertUser.run('recon_viewer', 'Recon Viewer', 'viewer@example.com', 'Report Viewer', pwHash).lastInsertRowid
  );

  billingToken = signToken({
    id: billingId,
    username: 'recon_billing',
    fullName: 'Recon Billing',
    email: 'billing@example.com',
    role: 'Billing Administrator',
    departmentId: null,
    tokenVersion: 1,
  });
  auditorToken = signToken({
    id: auditorId,
    username: 'recon_auditor',
    fullName: 'Recon Auditor',
    email: 'auditor@example.com',
    role: 'Auditor',
    departmentId: null,
    tokenVersion: 1,
  });
  viewerToken = signToken({
    id: viewerId,
    username: 'recon_viewer',
    fullName: 'Recon Viewer',
    email: 'viewer@example.com',
    role: 'Report Viewer',
    departmentId: null,
    tokenVersion: 1,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/v1', apiRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
});

afterEach(() => {
  db.exec(`
    DELETE FROM carrier_reconciliation_items;
    DELETE FROM carrier_reconciliation_batches;
    DELETE FROM logical_calls;
    DELETE FROM billing_periods;
  `);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('Carrier Invoice Parsing & Normalization Helpers', () => {
  it('parses RFC-4180 CSV with UTF-8 BOM, quoted commas, and escaped quotes', () => {
    const csv = '\uFEFF"Call Date","Dialed Number","Duration","Amount","Notes"\r\n2026-12-01,09171234567,02:05,"₱1,234.50","Line, ""quoted"""\r\n';
    const { headers, rows } = parseCsvTable(csv);
    expect(headers).toEqual(['Call Date', 'Dialed Number', 'Duration', 'Amount', 'Notes']);
    expect(rows).toEqual([['2026-12-01', '09171234567', '02:05', '₱1,234.50', 'Line, "quoted"']]);
  });

  it('rejects unclosed quoted CSV fields and preserves mid-field quotes literally', () => {
    expect(() => parseCsvTable('Date,Notes\n2026-12-01,"unclosed quote')).toThrow(/unclosed quoted field/i);

    const { headers, rows } = parseCsvTable('Date,Label,Amount\n2026-12-01,Part 12"A,10.00\n2026-12-02,Next,20.00');
    expect(headers).toEqual(['Date', 'Label', 'Amount']);
    expect(rows).toEqual([
      ['2026-12-01', 'Part 12"A', '10.00'],
      ['2026-12-02', 'Next', '20.00'],
    ]);
  });

  it('auto-detects common carrier invoice headers', () => {
    expect(
      detectColumnMapping(['Timestamp', 'Destination', 'Talk Time', 'Total Charge', 'Ref'])
    ).toEqual({
      date: 'Timestamp',
      number: 'Destination',
      duration: 'Talk Time',
      amount: 'Total Charge',
    });
  });

  it('normalizes phone numbers, dates, durations, and PHP currency strings accurately', () => {
    expect(normalizeDialedDigits('+63 917-123-4567')).toBe('09171234567');
    expect(normalizeDialedDigits('00639171234567')).toBe('09171234567');
    expect(numbersMatch('09171234567', '9171234567')).toBe(true);
    expect(numbersMatch('09171234567', '09181234567')).toBe(false);

    expect(parseInvoiceDate('2026-12-05 14:22:00')).toBe('2026-12-05');
    expect(parseInvoiceDate('12/05/2026')).toBe('2026-12-05');
    expect(parseInvoiceDate('25/12/2026')).toBe('2026-12-25');
    expect(parseInvoiceDate('2026-02-30')).toBeNull();
    expect(parseInvoiceDate('02/31/2026')).toBeNull();
    expect(parseInvoiceDate('2026-13-01')).toBeNull();
    expect(parseInvoiceDate('Dec 1, 2026')).toBe('2026-12-01');
    expect(parseInvoiceDate('2026-12-01T00:30:00Z')).toBe('2026-12-01');
    expect(parseInvoiceDate('2026')).toBeNull();
    expect(parseInvoiceDate('1')).toBeNull();

    expect(parseDurationSeconds('125')).toBe(125);
    expect(parseDurationSeconds('02:05')).toBe(125);
    expect(parseDurationSeconds('01:02:05')).toBe(3725);

    expect(parseAmountCentavos('₱1,234.50')).toBe(123450);
    expect(parseAmountCentavos('PHP 6.40')).toBe(640);
    expect(parseAmountCentavos('-5.25')).toBe(-525);
    expect(parseAmountCentavos('-PHP 10.50')).toBe(-1050);
    expect(parseAmountCentavos('PHP -10.50')).toBe(-1050);
    expect(parseAmountCentavos('(10.50)')).toBe(-1050);
    expect(parseAmountCentavos('(₱1,000.00)')).toBe(-100000);
    expect(parseAmountCentavos('-0.00')).toBe(0);
    expect(parseAmountCentavos('0x10')).toBeNull();
    expect(parseAmountCentavos('1e99')).toBeNull();
    expect(parseAmountCentavos('1e3')).toBeNull();
  });
});

describe('Carrier Reconciliation Engine & Formula-Safe CSV Export', () => {
  it('performs greedy 1-to-1 matching across matched, variance, unmatched_invoice, and unmatched_smdr', () => {
    insertOutboundCall({ key: 'c-match', date: '2026-12-10', number: '09171112222', durationSec: 120, baseCostCentavos: 1300 });
    insertOutboundCall({ key: 'c-var', date: '2026-12-10', number: '09182223333', durationSec: 120, baseCostCentavos: 1300 });
    insertOutboundCall({ key: 'c-smdr-only', date: '2026-12-10', number: '09193334444', durationSec: 60, baseCostCentavos: 650 });

    const csv = [
      'Call Date,Dialed Number,Duration,Amount',
      '2026-12-10,+63 917 111 2222,02:02,13.20', // matched within 5s & ₱0.50 tolerance
      '2026-12-10,09182223333,150,18.00', // variance (dur +30s, amt +₱5.00)
      '2026-12-10,=cmd|test,60,7.00', // formula injection attempt won't match digits
      '2026-12-10,09204445555,90,9.50', // unmatched invoice
      'bad-date,09170000000,60,1.00', // skipped row
    ].join('\n');

    const { batch, skippedRows } = runCarrierReconciliation({
      name: 'Dec Carrier Check',
      carrierName: 'Primary SIP',
      fileName: 'carrier-dec.csv',
      rawCsv: csv,
      columnMap: { date: 'Call Date', number: 'Dialed Number', duration: 'Duration', amount: 'Amount' },
      durationToleranceSec: 5,
      amountToleranceCentavos: 50,
      dateToleranceDays: 0,
      createdBy: 'recon_billing',
    });

    expect(skippedRows).toBe(2); // bad-date + "=cmd|test" (no digits)
    expect(batch.total_invoice_lines).toBe(3);
    expect(batch.matched_count).toBe(1);
    expect(batch.variance_count).toBe(1);
    expect(batch.unmatched_invoice_count).toBe(1);
    expect(batch.unmatched_smdr_count).toBe(1);
    expect(batch.invoice_total_centavos).toBe(1320 + 1800 + 950);
    expect(batch.smdr_total_centavos).toBe(1300 + 1300 + 650);
    expect(batch.variance_centavos).toBe(4070 - 3250);

    // Ensure CSV export neutralizes formula-leading notes/values
    const exported = exportReconciliationCsv(batch.id);
    expect(exported).not.toBeNull();
    expect(exported!.fileName).toContain('reconciliation-Dec-Carrier-Check.csv');
    expect(exported!.csv).toContain('Status,Invoice Row,Invoice Date');
    expect(exported!.csv).toContain('unmatched_invoice');
    expect(exported!.csv).toContain('unmatched_smdr');
  });

  it('escapes formula-leading strings in exported CSV cells', () => {
    insertOutboundCall({ key: 'c-f', date: '2026-12-11', number: '09175556666', durationSec: 60, baseCostCentavos: 650 });
    const csv = ['Date,Number,Duration,Amount', '2026-12-11,+09175556666,60,6.50'].join('\n');
    const { batch } = runCarrierReconciliation({
      name: 'Formula Safe Check',
      fileName: 'formula.csv',
      rawCsv: csv,
      columnMap: { date: 'Date', number: 'Number', duration: 'Duration', amount: 'Amount' },
      createdBy: 'recon_billing',
    });
    const exported = exportReconciliationCsv(batch.id)!;
    // "+09175556666" must be escaped with leading apostrophe by escapeCsvCell
    expect(exported.csv).toContain("'+09175556666");
  });

  it('exports more than 1,000 reconciliation rows without silent truncation and matches very large amounts', () => {
    insertOutboundCall({
      key: 'c-huge',
      date: '2026-12-12',
      number: '09179990000',
      durationSec: 60,
      baseCostCentavos: 1_500_000_000, // PHP 15,000,000.00 (exceeds old 999999999 score ceiling)
    });

    const lines = ['Date,Number,Duration,Amount', '2026-12-12,09179990000,60,1.00'];
    for (let i = 0; i < 1050; i++) {
      lines.push(`2026-12-12,0918000${String(i).padStart(4, '0')},60,1.50`);
    }

    const { batch } = runCarrierReconciliation({
      name: 'Large Export Batch',
      fileName: 'large.csv',
      rawCsv: lines.join('\n'),
      columnMap: { date: 'Date', number: 'Number', duration: 'Duration', amount: 'Amount' },
      createdBy: 'recon_billing',
    });

    expect(batch.total_invoice_lines).toBe(1051);
    expect(batch.variance_count).toBe(1); // matched huge amount call with variance rather than dropping it
    const exported = exportReconciliationCsv(batch.id)!;
    const csvLines = exported.csv.trim().split('\n');
    expect(csvLines.length).toBe(1052); // 1 header + 1051 items
  });

  it('matches exact short numbers and prefixed >=7-digit numbers without cross-matching unrelated numbers', () => {
    insertOutboundCall({ key: 'c-short', date: '2026-12-15', number: '1234', durationSec: 45, baseCostCentavos: 100 });
    insertOutboundCall({ key: 'c-pref', date: '2026-12-15', number: '00639175551234', durationSec: 60, baseCostCentavos: 650 });

    const csv = [
      'Date,Number,Duration,Amount',
      '2026-12-15,1234,45,1.00',
      '2026-12-15,09175551234,60,6.50',
      '2026-12-15,123456,45,1.00',
    ].join('\n');

    const { batch } = runCarrierReconciliation({
      name: 'Indexed Match Check',
      fileName: 'indexed.csv',
      rawCsv: csv,
      columnMap: { date: 'Date', number: 'Number', duration: 'Duration', amount: 'Amount' },
      createdBy: 'recon_billing',
    });

    expect(batch.matched_count).toBe(2);
    expect(batch.unmatched_invoice_count).toBe(1);
    expect(batch.unmatched_smdr_count).toBe(0);
  });
});

describe('Carrier Reconciliation API Endpoints, RBAC & Data Safety', () => {
  it('supports preview-csv, import, list, detail, export, delete, and preserves locked periods & logical_calls', async () => {
    const periodId = Number(
      db
        .prepare(
          "INSERT INTO billing_periods (period_code, start_date, end_date, status, locked_at, locked_by) VALUES ('2026-11', '2026-11-01', '2026-11-30', 'locked', datetime('now'), 'admin')"
        )
        .run().lastInsertRowid
    );
    const callId = insertOutboundCall({
      key: 'c-locked',
      date: '2026-11-15',
      number: '09178889999',
      durationSec: 180,
      baseCostCentavos: 1950,
      billingPeriodId: periodId,
    });

    const csvBytes = [
      'Call Date,Dialed Number,Duration,Amount',
      '2026-11-15,09178889999,180,21.50',
    ].join('\n');

    // RBAC: Report Viewer cannot view or import
    const viewerList = await fetch(`${baseUrl}/accounting/reconciliation`, {
      headers: { Authorization: `Bearer ${viewerToken}` },
    });
    expect(viewerList.status).toBe(403);

    // Preview CSV
    const previewForm = new FormData();
    previewForm.append('file', new Blob([csvBytes], { type: 'text/csv' }), 'nov-carrier.csv');
    const previewRes = await fetch(`${baseUrl}/accounting/reconciliation/preview-csv`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${billingToken}` },
      body: previewForm,
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      headers: string[];
      totalRows: number;
      suggestedMap: { date: string; number: string; duration: string; amount: string };
    };
    expect(previewJson.headers).toEqual(['Call Date', 'Dialed Number', 'Duration', 'Amount']);
    expect(previewJson.totalRows).toBe(1);
    expect(previewJson.suggestedMap.number).toBe('Dialed Number');

    // Import reconciliation against locked period (read-only against calls/periods)
    const importForm = new FormData();
    importForm.append('file', new Blob([csvBytes], { type: 'text/csv' }), 'nov-carrier.csv');
    importForm.append('name', 'November Carrier Statement');
    importForm.append('carrierName', 'Carrier One');
    importForm.append('billingPeriodId', String(periodId));
    importForm.append('durationToleranceSec', '5');
    importForm.append('amountToleranceCentavos', '50');
    importForm.append('dateToleranceDays', '0');
    importForm.append('columnMap', JSON.stringify(previewJson.suggestedMap));

    const importRes = await fetch(`${baseUrl}/accounting/reconciliation/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${billingToken}` },
      body: importForm,
    });
    expect(importRes.status).toBe(201);
    const importJson = (await importRes.json()) as {
      batch: { id: number; variance_count: number; variance_centavos: number };
    };
    expect(importJson.batch.variance_count).toBe(1);
    expect(importJson.batch.variance_centavos).toBe(200);

    // Auditor can read and export, but cannot delete
    const audDetail = await fetch(`${baseUrl}/accounting/reconciliation/${importJson.batch.id}?status=variance`, {
      headers: { Authorization: `Bearer ${auditorToken}` },
    });
    expect(audDetail.status).toBe(200);
    const audJson = (await audDetail.json()) as { totalItems: number; items: Array<{ status: string }> };
    expect(audJson.totalItems).toBe(1);
    expect(audJson.items[0].status).toBe('variance');

    const audExport = await fetch(`${baseUrl}/accounting/reconciliation/${importJson.batch.id}/export`, {
      headers: { Authorization: `Bearer ${auditorToken}` },
    });
    expect(audExport.status).toBe(200);
    expect(audExport.headers.get('content-type')).toContain('text/csv');
    expect(audExport.headers.get('content-disposition')).toContain('November-Carrier-Statement');
    const exportedText = await audExport.text();
    expect(exportedText).toContain('2026-11-15');
    expect(exportedText).toContain('Variance: amount Δ +2.00');

    const audDelete = await fetch(`${baseUrl}/accounting/reconciliation/${importJson.batch.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auditorToken}` },
    });
    expect(audDelete.status).toBe(403);

    // Billing admin can delete batch cleanly
    const delRes = await fetch(`${baseUrl}/accounting/reconciliation/${importJson.batch.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${billingToken}` },
    });
    expect(delRes.status).toBe(200);

    // Confirm historical logical_call and locked billing_period were never altered
    const callRow = db.prepare('SELECT base_cost_centavos, total_duration_sec FROM logical_calls WHERE id = ?').get(callId) as {
      base_cost_centavos: number;
      total_duration_sec: number;
    };
    expect(callRow.base_cost_centavos).toBe(1950);
    expect(callRow.total_duration_sec).toBe(180);

    const periodRow = db.prepare('SELECT status FROM billing_periods WHERE id = ?').get(periodId) as { status: string };
    expect(periodRow.status).toBe('locked');
  });

  it('F-144: throws when runCarrierReconciliation is given a nonexistent billingPeriodId', () => {
    expect(() =>
      runCarrierReconciliation({
        name: 'Missing Period Batch',
        billingPeriodId: 999_999,
        fileName: 'missing.csv',
        rawCsv: ['Date,Number,Duration,Amount', '2026-11-15,09175551111,00:01:00,5.00'].join('\n'),
        columnMap: { date: 'Date', number: 'Number', duration: 'Duration', amount: 'Amount' },
        createdBy: 'billing-admin',
      })
    ).toThrow('Billing period #999999 was not found.');
  });
});
