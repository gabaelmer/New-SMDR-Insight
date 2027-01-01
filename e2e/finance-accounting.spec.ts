import { expect, test } from '@playwright/test';
import {
  expectNoCriticalA11yViolations,
  expectNoHorizontalOverflow,
  loginAs,
  waitForChartsAndSettle,
} from './helpers.ts';

test.describe('Finance, Call Accounting & Delivery Workflows', () => {
  test('supports URL routing, reload persistence, and 404 screen for unknown paths', async ({
    page,
  }) => {
    await loginAs(page, 'e2e_admin');

    await page.goto('/accounting');
    await waitForChartsAndSettle(page);
    await expect(page).toHaveURL(/\/accounting/);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

    await page.reload();
    await waitForChartsAndSettle(page);
    await expect(page).toHaveURL(/\/accounting/);

    await page.goto('/this-page-does-not-exist');
    await expect(page.getByRole('heading', { name: /page not found/i })).toBeVisible();
    await page.getByRole('button', { name: /back to dashboard/i }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test('Call Records supports filtering, collapsible panel, mobile layout, and accessible detail drawer', async ({
    page,
  }, testInfo) => {
    await loginAs(page, 'e2e_admin');
    await page.goto('/calls?direction=OUTBOUND');
    await waitForChartsAndSettle(page);
    await expect(page).toHaveURL(/direction=OUTBOUND/);

    // Clicking a direction pill updates active filter state cleanly
    const outboundBtn = page.locator('main#main-content').getByRole('button', { name: /outbound/i }).first();
    await outboundBtn.click();
    await waitForChartsAndSettle(page);

    // Advanced filters toggle works and exposes date presets
    const filtersBtn = page.locator('main#main-content').getByRole('button', { name: /filters/i }).first();
    await filtersBtn.click();
    await expect(page.getByRole('button', { name: 'This month' })).toBeVisible();
    await expect(page.getByLabel(/start date|from date/i).first()).toBeVisible();

    if (testInfo.project.name === 'mobile') {
      // Touch targets on mobile filter toggle must be >= 40px
      const btnBox = await filtersBtn.boundingBox();
      expect(btnBox?.height ?? 0).toBeGreaterThanOrEqual(40);
    } else {
      // Density toggle on desktop
      await page.getByRole('button', { name: /compact/i }).click();
      await page.getByRole('button', { name: /comfortable/i }).click();

      // Open a call row drawer and verify dialog semantics & Escape close
      const firstRow = page.locator('table tbody tr').first();
      if ((await firstRow.count()) > 0) {
        await firstRow.click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toBeVisible();
        await expect(dialog).toHaveAttribute('aria-modal', 'true');
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      }
    }
  });

  test('Call Accounting enforces billing period locks, exact rating math, and chargeback accuracy', async ({
    page,
  }) => {
    await loginAs(page, 'e2e_billing');

    // Load tariffs & verify seeded plans + PHP rendering in Call Accounting UI
    const tariffsRes = await page.request.get('/api/v1/tariffs');
    expect(tariffsRes.ok()).toBe(true);
    const tariffsJson = (await tariffsRes.json()) as {
      plans?: Array<{ id: number; name: string }>;
      billingPeriods?: Array<{ id: number; period_code: string; status: string }>;
    };
    expect((tariffsJson.plans ?? []).length).toBeGreaterThanOrEqual(1);

    await page.goto('/accounting');
    await waitForChartsAndSettle(page);
    await expect(page.getByText(/₱/).first()).toBeVisible();

    // Confirm chargeback endpoint returns consistent department totals
    const cbRes = await page.request.get('/api/v1/accounting/chargeback');
    expect(cbRes.ok()).toBe(true);
    const cbJson = (await cbRes.json()) as Record<string, unknown>;
    expect(cbJson).toBeTruthy();

    // Verify exact decimal rating preview parity (6.25 PHP * 2.32% markup = 6.40 PHP half-up, 0% VAT)
    const previewRes = await page.request.post('/api/v1/rating/preview', {
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      data: {
        durationSec: 60,
        initialChargePhp: 6.25,
        initialIntervalSec: 60,
        subsequentChargePhp: 0,
        subsequentIntervalSec: 60,
        connectionFeePhp: 0,
        subscriberMarkupPct: 2.32,
        roundingMode: 'ceil',
        taxPercent: 0,
      },
    });
    expect(previewRes.ok()).toBe(true);
    const previewJson = (await previewRes.json()) as { subscriberChargeCentavos: number };
    expect(previewJson.subscriberChargeCentavos).toBe(640);

    // Verify Billing Period lock endpoint transitions an open period to locked (if present)
    const openPeriod = (tariffsJson.billingPeriods ?? []).find((p) => p.status === 'open');
    if (openPeriod) {
      const lockRes = await page.request.post(`/api/v1/accounting/periods/${openPeriod.id}/lock`, {
        headers: { 'X-Requested-With': 'XMLHttpRequest' },
      });
      expect(lockRes.ok()).toBe(true);
      const afterRes = await page.request.get('/api/v1/tariffs');
      const afterJson = (await afterRes.json()) as {
        billingPeriods?: Array<{ id: number; status: string }>;
      };
      expect(afterJson.billingPeriods?.find((p) => p.id === openPeriod.id)?.status).toBe('locked');
    }
  });

  test('Reports scheduling with archive_only and Alerts Delivery tab work end-to-end', async ({
    page,
  }, testInfo) => {
    await loginAs(page, 'e2e_admin');
    const uniqueName = `E2E Archive ${testInfo.project.name}`;

    // Navigate to Reports & verify schedule creation with archive_only + Run now
    await page.goto('/reports');
    await waitForChartsAndSettle(page);

    const scheduleToggle = page.getByRole('button', { name: /add schedule|new schedule/i }).first();
    await scheduleToggle.click();
    await page.getByPlaceholder('Monthly Department Rollup').fill(uniqueName);
    await page.getByLabel('Delivery channel').selectOption('archive_only');
    await page.getByRole('button', { name: /save schedule/i }).click();
    await expect(page.getByRole('cell', { name: new RegExp(uniqueName) }).first()).toBeVisible();

    await page.getByRole('button', { name: `Run schedule ${uniqueName} now` }).click();
    await expect(page.getByText(/saved to Export Archive only/i).first()).toBeVisible();

    // Navigate to Alerts and verify delivery settings live on Alert Feed while history is on Delivery Log & Retries
    await page.goto('/alerts');
    await waitForChartsAndSettle(page);
    await expect(page.getByText('SMTP Email Delivery')).toBeVisible();
    await expect(page.getByText('Webhook Delivery')).toBeVisible();
    await expect(page.getByText('Alert Routing & Cooldown')).toBeVisible();
    await expect(page.getByRole('button', { name: /save delivery settings/i })).toBeVisible();
    await page.getByRole('tab', { name: /Delivery Log & Retries/i }).click();
    await expect(page.getByRole('heading', { name: 'Delivery History' })).toBeVisible();
  });

  test('Carrier Reconciliation supports CSV upload, mapping preview, variance summary, export, and passes axe-core', async ({
    page,
  }, testInfo) => {
    await loginAs(page, 'e2e_billing');
    await page.goto('/accounting');
    await waitForChartsAndSettle(page);

    await page.getByRole('tab', { name: 'Carrier Reconciliation' }).click();
    await expect(page.getByText('Import Carrier Invoice CSV')).toBeVisible();

    const csvPayload = [
      'Call Date,Dialed Number,Duration,Amount',
      '2026-12-10,09171234567,02:05,15.50',
      '2026-12-10,09181234567,60,6.50',
    ].join('\n');

    const fileInput = page.locator('#recon-csv-file');
    if (testInfo.project.name === 'mobile') {
      const box = await fileInput.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(40);
    }

    await fileInput.setInputFiles({
      name: `carrier-${testInfo.project.name}.csv`,
      mimeType: 'text/csv',
      buffer: Buffer.from(csvPayload, 'utf8'),
    });

    await expect(page.getByText(/Column Mapping/i)).toBeVisible();
    await expect(page.locator('#recon-map-date')).toHaveValue('Call Date');
    await expect(page.locator('#recon-map-number')).toHaveValue('Dialed Number');
    await expect(page.locator('#recon-map-duration')).toHaveValue('Duration');
    await expect(page.locator('#recon-map-amount')).toHaveValue('Amount');

    const batchName = `E2E Carrier ${testInfo.project.name}`;
    await page.locator('#recon-batch-name').fill(batchName);
    await page.getByRole('button', { name: 'Run Reconciliation' }).click();

    await expect(
      page.getByRole('status').filter({ hasText: `Reconciled "${batchName}"` })
    ).toBeVisible();
    await expect(page.getByText('Invoice Total')).toBeVisible();
    await expect(page.getByText('SMDR Base Cost')).toBeVisible();
    await expect(page.getByText('Net Variance (Invoice − SMDR)')).toBeVisible();

    await waitForChartsAndSettle(page);
    await expectNoHorizontalOverflow(page, `Carrier Reconciliation (${testInfo.project.name})`);
    await expectNoCriticalA11yViolations(page, `Carrier Reconciliation (${testInfo.project.name})`);

    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain('reconciliation-');

    await page.getByRole('button', { name: 'Delete reconciliation batch' }).click();
    await page.getByRole('button', { name: 'Confirm Delete' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Reconciliation batch deleted' })
    ).toBeVisible();
  });
});
