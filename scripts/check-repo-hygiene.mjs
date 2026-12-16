import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.cwd();

const FORBIDDEN_PATTERNS = [
  /(^|\/)data(\/|$)/i,
  /(^|\/)backups(\/|$)/i,
  /(^|\/)spool(\/|$)/i,
  /(^|\/)archives(\/|$)/i,
  /(^|\/)reports(\/|$)/i,
  /\.db$/i,
  /\.db-wal$/i,
  /\.db-shm$/i,
  /\.db-journal$/i,
  /\.sqlite3?$/i,
];

function assertGitignore() {
  const gitignorePath = path.join(rootDir, '.gitignore');
  if (!fs.existsSync(gitignorePath)) {
    throw new Error('.gitignore is missing');
  }
  const content = fs.readFileSync(gitignorePath, 'utf8');
  const required = ['data/', '*.db', '*.db-wal', '*.db-shm', '*.db-journal', 'spool/', 'backups/', 'archives/', 'reports/'];
  const missing = required.filter((rule) => !content.split(/\r?\n/).some((line) => line.trim() === rule));
  if (missing.length > 0) {
    throw new Error(`.gitignore is missing required runtime ignore rules: ${missing.join(', ')}`);
  }
}

function assertPackageFiles() {
  const pkgPath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    throw new Error('package.json must declare a "files" allowlist excluding runtime data');
  }
  for (const entry of pkg.files) {
    if (FORBIDDEN_PATTERNS.some((rx) => rx.test(entry))) {
      throw new Error(`package.json "files" allowlist must not include runtime artifact pattern "${entry}"`);
    }
  }
}

function assertGitTrackedFilesClean() {
  const gitDir = path.join(rootDir, '.git');
  if (!fs.existsSync(gitDir)) {
    return { checkedGit: false, trackedViolations: [] };
  }
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: rootDir, encoding: 'utf8' });
  const files = out.split('\0').filter(Boolean);
  const violations = files.filter((filePath) => FORBIDDEN_PATTERNS.some((rx) => rx.test(filePath)));
  if (violations.length > 0) {
    throw new Error(`Tracked runtime database/backup/spool files found in git index: ${violations.join(', ')}`);
  }
  return { checkedGit: true, trackedViolations: violations };
}

function assertNpmPackClean() {
  try {
    const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(out);
    const packedPaths = (parsed[0]?.files ?? []).map((f) => f.path);
    const violations = packedPaths.filter((p) => FORBIDDEN_PATTERNS.some((rx) => rx.test(p)));
    if (violations.length > 0) {
      throw new Error(`Release package contains forbidden runtime artifacts: ${violations.join(', ')}`);
    }
    return { checkedNpmPack: true, fileCount: packedPaths.length };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Release package contains')) {
      throw err;
    }
    return { checkedNpmPack: false, fileCount: 0 };
  }
}

export function runRepoHygieneCheck() {
  assertGitignore();
  assertPackageFiles();
  const gitRes = assertGitTrackedFilesClean();
  const packRes = assertNpmPackClean();
  return { ok: true, ...gitRes, ...packRes };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = runRepoHygieneCheck();
  console.log('[hygiene] OK:', JSON.stringify(result));
}
