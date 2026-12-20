import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const port = process.env.E2E_PORT || '3108';
const password = process.env.E2E_PASSWORD;
if (!password) {
  console.error('E2E_PASSWORD is required.');
  process.exit(1);
}

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smdr-playwright-'));

const cleanup = () => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on exit
  }
};

// Seed realistic demo dataset + deterministic E2E users into the isolated temp DB
const seedScript = `
  import { db, initSchema } from './src/server/db.ts';
  import { seedInitialData } from './src/server/seed.ts';
  import { hashPassword } from './src/server/auth.ts';
  initSchema();
  seedInitialData({ cleanProduction: false });
  const pwHash = hashPassword(process.env.E2E_PASSWORD);
  const insertUser = db.prepare(
    'INSERT OR REPLACE INTO users (username, full_name, email, role, password_hash, active) VALUES (?, ?, ?, ?, ?, 1)'
  );
  insertUser.run('e2e_admin', 'E2E Super Admin', 'e2e-admin@example.com', 'Super Administrator', pwHash);
  insertUser.run('e2e_billing', 'E2E Billing Admin', 'e2e-billing@example.com', 'Billing Administrator', pwHash);
  insertUser.run('e2e_viewer', 'E2E Report Viewer', 'e2e-viewer@example.com', 'Report Viewer', pwHash);
  // Seed one billing period so lock/period checks have a concrete record
  db.prepare(
    "INSERT OR IGNORE INTO billing_periods (period_code, start_date, end_date, status) VALUES ('2026-11', '2026-11-01', '2026-11-30', 'open')"
  ).run();
  db.close();
`;

execFileSync('npx', ['tsx', '-e', seedScript], {
  stdio: 'inherit',
  env: {
    ...process.env,
    SMDR_DATA_DIR: dataDir,
    SMDR_CLEAN_INSTALL: 'false',
    NODE_ENV: 'development',
    E2E_PASSWORD: password,
  },
});

const serverProc = spawn('npx', ['tsx', 'server.ts'], {
  stdio: 'inherit',
  env: {
    ...process.env,
    NODE_ENV: 'production',
    PORT: port,
    SMDR_HTTP_HOST: '127.0.0.1',
    SMDR_DATA_DIR: dataDir,
    SMDR_ENABLE_SIMULATOR: 'false',
    SMDR_CLEAN_INSTALL: 'false',
    SMDR_SESSION_SECRET: 'e2e-isolated-session-secret-0123456789',
    SMDR_DELIVERY_SECRET: 'e2e-isolated-delivery-secret-0123456789',
  },
});

const forwardSignal = (signal) => {
  if (!serverProc.killed) {
    serverProc.kill(signal);
  }
};
process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));
serverProc.on('exit', (code) => {
  cleanup();
  process.exit(code ?? 0);
});
