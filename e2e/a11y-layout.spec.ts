import { expect, test } from '@playwright/test';
import {
  expectNoCriticalA11yViolations,
  expectNoHorizontalOverflow,
  loginAs,
  waitForChartsAndSettle,
} from './helpers.ts';

test.describe('Accessibility & Responsive Layout (axe-core)', () => {
  test('login screen passes axe-core, has zero overflow, and skips duplicate phone softkeys', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');
    await page.locator('#smdr-login-username').waitFor({ state: 'visible' });
    await waitForChartsAndSettle(page);

    await expectNoHorizontalOverflow(page, 'Login');
    await expectNoCriticalA11yViolations(page, 'Login');

    const softkeyTabStops = await page.evaluate(() => {
      const hidden = document.querySelectorAll('[aria-hidden="true"] button');
      return Array.from(hidden).filter((b) => (b as HTMLButtonElement).tabIndex >= 0).length;
    });
    expect(softkeyTabStops).toBe(0);
    expect(pageErrors).toEqual([]);
  });

  test('authenticated routes pass axe-core and have zero horizontal overflow', async ({
    page,
  }, testInfo) => {
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await loginAs(page, 'e2e_admin');
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!text.includes('WebSocket')) consoleErrors.push(text);
      }
    });

    // Verify skip link exists and points to main content
    const skipLink = page.locator('a.skip-link[href="#main-content"]');
    await expect(skipLink).toHaveCount(1);

    const routes = [
      { path: '/', label: 'Dashboard' },
      { path: '/calls', label: 'Call Records' },
      { path: '/accounting', label: 'Call Accounting' },
      { path: '/tariffs', label: 'Tariffs' },
      { path: '/reports', label: 'Reports' },
      { path: '/alerts', label: 'Alerts' },
      { path: '/pbx', label: 'PBX Systems' },
      { path: '/organization', label: 'Organization' },
      { path: '/inspector', label: 'SMDR Inspector' },
      { path: '/audit', label: 'Audit Logs' },
      { path: '/admin', label: 'Admin' },
      { path: '/help', label: 'Help' },
    ];

    for (const route of routes) {
      await page.goto(route.path);
      await page.locator('main#main-content').waitFor({ state: 'visible' });
      await waitForChartsAndSettle(page);

      await expectNoHorizontalOverflow(page, `${testInfo.project.name}:${route.label}`);
      await expectNoCriticalA11yViolations(page, `${testInfo.project.name}:${route.label}`);

      // Every ECharts canvas wrapper must expose role="img" with an accessible name
      const unlabeledCharts = await page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll('[role="img"]'));
        return imgs.filter((el) => !(el.getAttribute('aria-label') || '').trim()).length;
      });
      expect(unlabeledCharts, `Unlabeled chart on ${route.label}`).toBe(0);
    }

    // Check Alerts → Alert Feed delivery settings and Delivery Log & Retries tab
    await page.goto('/alerts');
    await waitForChartsAndSettle(page);
    await page.getByText('SMTP Email Delivery').waitFor({ state: 'visible' });
    await page.getByRole('tab', { name: /Delivery Log & Retries/i }).click();
    await page.getByRole('heading', { name: 'Delivery History' }).waitFor({ state: 'visible' });
    await expectNoHorizontalOverflow(page, `${testInfo.project.name}:Alerts Delivery`);
    await expectNoCriticalA11yViolations(page, `${testInfo.project.name}:Alerts Delivery`);

    // Check dark mode toggle & re-verify Dashboard contrast/a11y on desktop
    if (testInfo.project.name === 'desktop') {
      await page.goto('/');
      await waitForChartsAndSettle(page);
      const themeBtn = page.getByRole('button', { name: /switch to dark mode|dark mode|light mode|theme/i }).first();
      if (await themeBtn.isVisible()) {
        await themeBtn.click();
        await waitForChartsAndSettle(page);
        await expectNoHorizontalOverflow(page, 'Dashboard (Dark Mode)');
        await expectNoCriticalA11yViolations(page, 'Dashboard (Dark Mode)');
      }
    }

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
