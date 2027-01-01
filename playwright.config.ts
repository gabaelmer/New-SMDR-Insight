import crypto from 'node:crypto';
import fs from 'node:fs';
import { chromium, defineConfig, devices } from '@playwright/test';

const e2ePort = Number(process.env.E2E_PORT || 3108);
const e2eBaseUrl = `http://127.0.0.1:${e2ePort}`;
// Ephemeral password shared between test runner and isolated temp server process
const e2ePassword = process.env.E2E_PASSWORD || `E2e-${crypto.randomBytes(12).toString('base64url')}`;
process.env.E2E_PASSWORD = e2ePassword;

function resolveExecutablePath(): string | undefined {
  const override = process.env.PLAYWRIGHT_EXECUTABLE_PATH?.trim();
  if (override) return override;
  try {
    const defaultPath = chromium.executablePath();
    if (defaultPath && fs.existsSync(defaultPath)) return undefined;
  } catch {
    // Fall through to system/container probe
  }
  const candidates = [
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const resolvedExecutablePath = resolveExecutablePath();

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  use: {
    baseURL: e2eBaseUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    reducedMotion: 'reduce',
    ...(resolvedExecutablePath
      ? { launchOptions: { executablePath: resolvedExecutablePath } }
      : {}),
  },
  webServer: {
    command: 'node e2e/start-server.mjs',
    url: `${e2eBaseUrl}/api/v1/health`,
    timeout: 60_000,
    reuseExistingServer: false,
    env: {
      E2E_PORT: String(e2ePort),
      E2E_PASSWORD: e2ePassword,
    },
  },
  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
    {
      name: 'mobile',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
});
