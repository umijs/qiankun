import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { chromium } from 'playwright';

import { BROWSER_CONTEXT_OPTIONS } from './src/browser.mjs';
import { CHROMIUM_LAUNCH_ARGS } from './src/origins.mjs';
import {
  evaluateSandboxHotpathGates,
  parseSandboxHotpathOptions,
  renderSandboxHotpathSummary,
} from './src/sandbox-hotpath-gates.mjs';

const execFileAsync = promisify(execFile);
const benchmarkRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = dirname(benchmarkRoot);
const hostDistRoot = join(benchmarkRoot, 'fixtures/host/dist');

const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function makeEsmGraph(count, withCollisions) {
  const files = new Map();
  const bodyFiller = (idx) => {
    const lines = [];
    if (withCollisions && idx % 5 === 0) {
      lines.push(`const Notification = "local_notif_${idx}";`);
      lines.push(`function find(x) { return x + ${idx}; }`);
    }
    lines.push(`export const id_${idx} = ${idx};`);
    lines.push(`export function compute_${idx}(n) {`);
    lines.push(`  const w = typeof window !== 'undefined' ? 1 : 0;`);
    lines.push(`  const d = typeof document !== 'undefined' ? 1 : 0;`);
    lines.push(`  const p = performance.now() > 0 ? 1 : 0;`);
    lines.push(`  let s = w + d + p + n;`);
    for (let k = 0; k < 20; k += 1) {
      lines.push(`  s += Math.imul(s + ${k}, 3) & 0xff;`);
    }
    lines.push(`  return s;`);
    lines.push(`}`);
    for (let k = 0; k < 25; k += 1) {
      lines.push(
        `function util_${idx}_${k}(a, b) { const o = { a, b, tag: "mod_${idx}_${k}", ok: Boolean(a) }; return Object.keys(o).length + Array.isArray(a ? [1] : []); }`,
      );
    }
    return lines.join('\n');
  };

  const groupSize = Math.max(1, Math.floor(Math.sqrt(count)));
  const entryImports = [];
  const entryAdds = [];
  let idx = 0;
  let groupIdx = 0;
  while (idx < count) {
    const gImports = [];
    const gAdds = [];
    const end = Math.min(count, idx + groupSize);
    for (let j = idx; j < end; j += 1) {
      files.set(`mod_${j}.js`, bodyFiller(j));
      gImports.push(`import { compute_${j} } from './mod_${j}.js';`);
      gAdds.push(`compute_${j}(1)`);
    }
    const gName = `group_${groupIdx}.js`;
    files.set(
      gName,
      `${gImports.join('\n')}\nexport function runGroup_${groupIdx}() { return ${gAdds.join(' + ')}; }\n`,
    );
    entryImports.push(`import { runGroup_${groupIdx} } from './${gName}';`);
    entryAdds.push(`runGroup_${groupIdx}()`);
    groupIdx += 1;
    idx = end;
  }
  files.set('entry.js', `${entryImports.join('\n')}\nexport const total = ${entryAdds.join(' + ')};\n`);
  return files;
}

async function getGitState() {
  try {
    const [commitResult, statusResult] = await Promise.all([
      execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot }),
      execFileAsync('git', ['status', '--porcelain'], { cwd: repositoryRoot }),
    ]);
    return { commit: commitResult.stdout.trim(), dirty: statusResult.stdout.trim().length > 0 };
  } catch {
    return { commit: 'unknown', dirty: false };
  }
}

function createHotpathServer(staticRoot) {
  const absoluteRoot = resolve(staticRoot);
  const esmGraphs = {
    100: makeEsmGraph(100, false),
    '100_collide': makeEsmGraph(100, true),
  };

  let origin = '';
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Access-Control-Allow-Origin', '*');
    const url = new URL(request.url ?? '/', origin || 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);

    // Dynamic ESM graph files: /esm/<graphName>/<runTag>/<fileName>
    if (pathname.startsWith('/esm/')) {
      const parts = pathname.split('/').filter(Boolean);
      const graphName = parts[1];
      const fileName = parts[3];
      const content = esmGraphs[graphName]?.get(fileName);
      if (content !== undefined) {
        response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        response.end(content);
        return;
      }
      response.writeHead(404);
      response.end('Not Found');
      return;
    }

    // Delayed sibling @import CSS parts: /css-import/part-<idx>.css?delay=<ms>
    const cssImportMatch = /^\/css-import\/part-(\d+)\.css$/u.exec(pathname);
    if (cssImportMatch) {
      const idx = Number(cssImportMatch[1]);
      const rawDelay = Number(url.searchParams.get('delay') ?? '30');
      const delayMs = Number.isFinite(rawDelay) ? Math.max(0, Math.min(500, rawDelay)) : 30;
      await new Promise((resolveTimer) => setTimeout(resolveTimer, delayMs));
      response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      response.end(`.import-part-${idx} { --import-order: ${idx}; color: rgb(${idx * 30}, 10, 20); }\n`);
      return;
    }

    // Static Vite host fixture files
    const requestedPath = pathname === '/' ? '/sandbox-hotpath.html' : pathname;
    const filePath = resolve(join(absoluteRoot, requestedPath));
    const rel = relative(absoluteRoot, filePath);
    if (rel.startsWith('..') || rel === '') {
      response.writeHead(403);
      response.end('Forbidden');
      return;
    }
    try {
      const content = await readFile(filePath);
      response.writeHead(200, {
        'Content-Length': content.byteLength,
        'Content-Type': CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream',
      });
      response.end(content);
    } catch {
      response.writeHead(404);
      response.end('Not Found');
    }
  });

  return {
    async start() {
      await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolveListen();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('hotpath benchmark server did not expose a TCP port');
      }
      origin = `http://127.0.0.1:${address.port}`;
      return origin;
    },
    async close() {
      if (!server.listening) return;
      await new Promise((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()));
      });
    },
  };
}

async function runSuiteInFreshPage(browser, baseUrl, timeoutMs, evaluator) {
  const context = await browser.newContext(BROWSER_CONTEXT_OPTIONS);
  try {
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => {
      pageErrors.push(error instanceof Error ? error.message : String(error));
    });
    await page.goto(`${baseUrl}/sandbox-hotpath.html`, { timeout: timeoutMs, waitUntil: 'load' });
    await page.waitForFunction(() => Boolean(window.__SANDBOX_HOTPATH__), null, { timeout: timeoutMs });
    const result = await evaluator(page);
    if (pageErrors.length > 0) {
      throw new Error(`uncaught pageerror during hotpath gate: ${pageErrors.join('; ')}`);
    }
    return result;
  } finally {
    await context.close();
  }
}

async function main() {
  const startedAt = performance.now();
  const options = parseSandboxHotpathOptions(process.argv.slice(2));
  const git = await getGitState();
  const server = createHotpathServer(hostDistRoot);
  const baseUrl = await server.start();
  const browser = await chromium.launch({ args: CHROMIUM_LAUNCH_ARGS, headless: true });

  let browserVersion = 'unknown';
  let measurement;
  try {
    browserVersion = browser.version();
    const runtime = await runSuiteInFreshPage(browser, baseUrl, options.timeoutMs, (page) =>
      page.evaluate(({ runs, warmup }) => window.__SANDBOX_HOTPATH__.runRuntimeSuite({ runs, warmup }), {
        runs: options.runs,
        warmup: options.warmup,
      }),
    );
    const style = await runSuiteInFreshPage(browser, baseUrl, options.timeoutMs, (page) =>
      page.evaluate(
        ({ importCount, importDelayMs, importRuns, runs, url, warmup }) =>
          window.__SANDBOX_HOTPATH__.runStyleSuite({
            baseUrl: url,
            importCount,
            importDelayMs,
            importRuns,
            runs,
            warmup,
          }),
        {
          importCount: options.importCount,
          importDelayMs: options.importDelayMs,
          importRuns: options.importRuns,
          runs: options.styleRuns,
          url: baseUrl,
          warmup: options.styleWarmup,
        },
      ),
    );
    const esm = await runSuiteInFreshPage(browser, baseUrl, options.timeoutMs, (page) =>
      page.evaluate(
        ({ esmRuns, sourcemapRuns, sourcemapWarmup, url }) =>
          window.__SANDBOX_HOTPATH__.runEsmSuite({
            baseUrl: url,
            esmRuns,
            sourcemapRuns,
            sourcemapWarmup,
          }),
        {
          esmRuns: options.esmRuns,
          sourcemapRuns: options.sourcemapRuns,
          sourcemapWarmup: options.sourcemapWarmup,
          url: baseUrl,
        },
      ),
    );
    measurement = { esm, runtime, style };
  } finally {
    await browser.close();
    await server.close();
  }

  const evaluation = evaluateSandboxHotpathGates(measurement);
  const metadata = {
    arch: os.arch(),
    browserVersion,
    commit: git.commit,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cpuCount: os.cpus().length,
    dirty: git.dirty,
    elapsedMs: Math.round(performance.now() - startedAt),
    nodeVersion: process.version,
    options,
    platform: os.platform(),
  };

  const summary = renderSandboxHotpathSummary({ evaluation, measurement, metadata });
  console.log(summary);

  if (options.summaryFile) {
    const summaryPath = resolve(options.summaryFile);
    await mkdir(dirname(summaryPath), { recursive: true });
    await writeFile(summaryPath, summary, 'utf8');
  }
  if (options.jsonFile) {
    const jsonPath = resolve(options.jsonFile);
    await mkdir(dirname(jsonPath), { recursive: true });
    await writeFile(jsonPath, `${JSON.stringify({ evaluation, measurement, metadata }, null, 2)}\n`, 'utf8');
  }

  if (options.check && !evaluation.passed) {
    process.exitCode = 1;
  }
}

await main();
