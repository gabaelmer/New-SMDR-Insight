import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';

export function getE2ePassword(): string {
  const pw = process.env.E2E_PASSWORD;
  if (!pw) throw new Error('E2E_PASSWORD is missing in Playwright runner env.');
  return pw;
}

export async function loginAs(page: Page, username: string, password = getE2ePassword()): Promise<void> {
  await page.goto('/');
  await page.locator('#smdr-login-username').waitFor({ state: 'visible' });
  await page.locator('#smdr-login-username').fill(username);
  await page.locator('#smdr-login-password').fill(password);
  await page.getByRole('button', { name: /sign in/i }).click();
  await page.locator('main#main-content').waitFor({ state: 'visible' });
}

export async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const configuredWidth = page.viewportSize()?.width;
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  const limit = configuredWidth ? Math.min(metrics.innerWidth, configuredWidth) : metrics.innerWidth;
  expect(
    metrics.scrollWidth,
    `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > viewportWidth=${limit} (innerWidth=${metrics.innerWidth})`
  ).toBeLessThanOrEqual(limit + 1);
}

export async function expectNoCriticalA11yViolations(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();

  const blocking = results.violations.filter(
    (v) => v.impact === 'critical' || v.impact === 'serious'
  );

  if (blocking.length > 0) {
    const summary = blocking
      .map(
        (v) =>
          `[${v.impact}] ${v.id}: ${v.help} (${v.nodes.length} node(s): ${v.nodes
            .slice(0, 3)
            .map((n) => n.target.join(' '))
            .join(', ')})`
      )
      .join('\n');
    expect(blocking, `axe-core violations on ${label}:\n${summary}`).toEqual([]);
  }
}

export async function waitForChartsAndSettle(page: Page): Promise<void> {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(250);
}
