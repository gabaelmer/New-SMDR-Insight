import crypto from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

const e2ePort = Number(process.env.E2E_PORT || 3108);
const e2eBaseUrl = `http://127.0.0.1:${e2ePort}`;
// Ephemeral password shared between test runner and isolated temp server process
const e2ePassword = process.env.E2E_PASSWORD || `E2e-${crypto.randomBytes(12).toString('base64url')}`;
process.env.E2E_PASSWORD = e2ePassword;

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
