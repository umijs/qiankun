import { spawn } from 'node:child_process';

function run(command) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Command failed with exit code ${code}: ${command}`));
      }
    });
  });
}

// fixtures/main's default Vite config clears dist (`emptyOutDir: true`) while the strict React
// build writes into the same dist with `emptyOutDir: false`, so those two must stay ordered.
await Promise.all([
  run('tsc -p tsconfig.json --noEmit'),
  run('vite build fixtures/main').then(() =>
    run('vite build --config fixtures/main/vite.strict.config.ts fixtures/main'),
  ),
  run('vite build fixtures/sub-nested'),
  run('vite build fixtures/sub-vite'),
  run('pnpm --filter @qiankunjs/example-standalone-sandbox run build'),
]);
