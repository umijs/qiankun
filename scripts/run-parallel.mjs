import { spawn } from 'node:child_process';

/**
 * Runs multiple shell commands in parallel, buffering each task's output so CI logs stay readable
 * instead of interleaving lines from concurrent tasks.
 */
const specs = process.argv.slice(2);
if (specs.length === 0) {
  console.error('Usage: node scripts/run-parallel.mjs "<label>=<command>" ...');
  process.exit(1);
}

const isCI = Boolean(process.env.CI);

function runTask(spec) {
  const separator = spec.indexOf('=');
  const label = separator === -1 ? spec : spec.slice(0, separator);
  const command = separator === -1 ? spec : spec.slice(separator + 1);
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (error) => {
      chunks.push(Buffer.from(`${error.stack ?? error.message}\n`));
      resolve({ label, code: 1, durationMs: Date.now() - startedAt, output: Buffer.concat(chunks).toString('utf8') });
    });
    child.on('close', (code, signal) => {
      resolve({
        label,
        code: code ?? (signal ? 1 : 0),
        durationMs: Date.now() - startedAt,
        output: Buffer.concat(chunks).toString('utf8'),
      });
    });
  });
}

const results = await Promise.all(specs.map(runTask));
let failed = false;

for (const result of results) {
  const seconds = (result.durationMs / 1000).toFixed(1);
  const status = result.code === 0 ? 'PASS' : `FAIL (exit ${result.code})`;
  if (result.code !== 0) {
    failed = true;
    console.error(`\n❌ ${result.label} — ${status} (${seconds}s)`);
    if (result.output.trim()) {
      process.stderr.write(result.output);
      if (!result.output.endsWith('\n')) process.stderr.write('\n');
    }
  } else if (isCI) {
    console.log(`::group::✅ ${result.label} (${seconds}s)`);
    if (result.output.trim()) {
      process.stdout.write(result.output);
      if (!result.output.endsWith('\n')) process.stdout.write('\n');
    }
    console.log('::endgroup::');
  } else {
    console.log(`✅ ${result.label} (${seconds}s)`);
  }
}

if (failed) {
  process.exit(1);
}
