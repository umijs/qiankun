import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const e2eRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rawDir = join(e2eRoot, '.coverage-tmp');

rmSync(rawDir, { recursive: true, force: true });

const env = { ...process.env, E2E_COVERAGE: '1' };

function run(command) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(command, {
      cwd: e2eRoot,
      shell: true,
      stdio: 'inherit',
      env,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolveDone();
      } else {
        reject(new Error(`Command failed with exit code ${code}: ${command}`));
      }
    });
  });
}

await run('pnpm run build:fixtures');
await run('playwright test --project=chromium');
await run('node scripts/report-coverage.mjs');
