import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import remapping from '@jridgewell/remapping';
import { parse } from 'acorn';
import convert from 'ast-v8-to-istanbul';
import libCoverage from 'istanbul-lib-coverage';
import libReport from 'istanbul-lib-report';
import reports from 'istanbul-reports';
import {
  COVERAGE_METRICS,
  normalizeFileCoverage,
  parseCoverageThreshold,
  REQUIRED_BROWSER_PACKAGES,
  validateCoverageResult,
} from './coverage-gate.mjs';

const e2eRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(e2eRoot, '..');
const rawDir = join(e2eRoot, '.coverage-tmp');
const outputDir = join(repoRoot, 'coverage', 'e2e');

// Read single-source-of-truth ports from e2e/ports.ts without relying on TS execution in Node.
const portsSource = readFileSync(join(e2eRoot, 'ports.ts'), 'utf8');
function readPort(key) {
  const match = portsSource.match(new RegExp(`['"]?${key}['"]?\\s*:\\s*(\\d+)`));
  if (!match) throw new Error(`Port "${key}" not found in e2e/ports.ts`);
  return Number(match[1]);
}

const ORIGIN_TO_DIST = new Map([
  [`http://localhost:${readPort('main')}`, join(e2eRoot, 'fixtures', 'main', 'dist')],
  [`http://localhost:${readPort('sub-nested')}`, join(e2eRoot, 'fixtures', 'sub-nested', 'dist')],
  [`http://localhost:${readPort('standalone-sandbox')}`, join(repoRoot, 'examples', 'standalone-sandbox', 'dist')],
]);

const toPosix = (p) => p.split(sep).join('/');

function resolveBundlePath(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const distRoot = ORIGIN_TO_DIST.get(parsed.origin);
  if (!distRoot) return undefined;
  const relPath = decodeURIComponent(parsed.pathname).replace(/^\/+/, '');
  const fullPath = resolve(distRoot, relPath);
  return fullPath.startsWith(distRoot) && existsSync(fullPath) ? fullPath : undefined;
}

function isTrackablePackageSource(filePath) {
  const rel = toPosix(relative(repoRoot, filePath));
  if (!rel.startsWith('packages/')) return false;
  if (!rel.includes('/src/')) return false;
  if (!/\.(?:ts|tsx)$/.test(rel) || rel.endsWith('.d.ts')) return false;
  if (
    rel.startsWith('packages/single-spa/') ||
    rel.includes('/__tests__/') ||
    rel.includes('/writable-dom/') ||
    rel.includes('/_virtual/') ||
    /\.(?:test|spec)\.(?:ts|tsx)$/.test(rel)
  ) {
    return false;
  }
  return existsSync(filePath);
}

function collectBuiltPackageSources() {
  const builtSources = new Set();
  const walkMaps = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walkMaps(full);
      } else if (entry.name.endsWith('.js.map')) {
        const map = JSON.parse(readFileSync(full, 'utf8'));
        const sourceRoot = map.sourceRoot ? resolve(dirname(full), map.sourceRoot) : dirname(full);
        for (const src of map.sources ?? []) {
          if (!src || src.startsWith('\0')) continue;
          const abs = src.startsWith('file://') ? fileURLToPath(src) : resolve(sourceRoot, src);
          if (isTrackablePackageSource(abs)) {
            builtSources.add(toPosix(relative(repoRoot, abs)));
          }
        }
      }
    }
  };
  for (const pkgPrefix of REQUIRED_BROWSER_PACKAGES) {
    walkMaps(join(repoRoot, pkgPrefix, 'dist', 'esm'));
  }
  return [...builtSources].sort();
}

function resolveMapSources(map, mapDir) {
  const sourceRoot = map.sourceRoot ? resolve(mapDir, map.sourceRoot) : mapDir;
  return {
    ...map,
    sourceRoot: undefined,
    sources: (map.sources ?? []).map((src) => {
      if (!src || src.startsWith('\0')) return src;
      if (src.startsWith('file://')) return fileURLToPath(src);
      return resolve(sourceRoot, src);
    }),
  };
}

const innerMapCache = new Map();

function loadComposedSourceMap(bundlePath) {
  const outerMapPath = `${bundlePath}.map`;
  if (!existsSync(outerMapPath)) return undefined;

  const outerRaw = JSON.parse(readFileSync(outerMapPath, 'utf8'));
  const outerMap = resolveMapSources(outerRaw, dirname(outerMapPath));

  const composed = remapping(outerMap, (file) => {
    if (!file || !file.endsWith('.js')) return null;
    if (innerMapCache.has(file)) return innerMapCache.get(file);

    const innerMapPath = `${file}.map`;
    if (!existsSync(innerMapPath)) {
      innerMapCache.set(file, null);
      return null;
    }

    const innerRaw = JSON.parse(readFileSync(innerMapPath, 'utf8'));
    const innerMap = resolveMapSources(innerRaw, dirname(innerMapPath));
    innerMapCache.set(file, innerMap);
    return innerMap;
  });

  return composed;
}

function parseBundleAst(code) {
  try {
    return parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  } catch {
    return parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
  }
}

const threshold = parseCoverageThreshold(process.env.E2E_COVERAGE_THRESHOLD ?? '100');

if (!existsSync(rawDir)) {
  throw new Error(`No raw E2E coverage directory found at ${rawDir}`);
}

const workerFiles = readdirSync(rawDir).filter((file) => file.endsWith('.json'));
if (workerFiles.length === 0) {
  throw new Error(`No raw E2E coverage files found in ${rawDir}`);
}

const processCovs = workerFiles.map((file) => JSON.parse(readFileSync(join(rawDir, file), 'utf8')));

// Group raw per-page V8 script coverages by resolved bundle path on disk (query strings or cache busters may vary).
// Converting each page's V8 coverage to Istanbul before merging avoids negative branch counts that occur
// when @bcoe/v8-coverage merges heterogeneous block-range trees across separate page runs.
const byBundlePath = new Map();
for (const cov of processCovs) {
  for (const script of cov.result ?? []) {
    const bundlePath = resolveBundlePath(script.url);
    if (!bundlePath) continue;
    const list = byBundlePath.get(bundlePath) ?? [];
    list.push(script);
    byBundlePath.set(bundlePath, list);
  }
}

const coverageMap = libCoverage.createCoverageMap({});
let totalClampedBranches = 0;
const clampedByFile = new Map();

for (const [bundlePath, scripts] of byBundlePath) {
  const sourceMap = loadComposedSourceMap(bundlePath);
  if (!sourceMap) continue;

  // Skip bundles that do not reference any trackable qiankun package source.
  const hasTrackableSource = (sourceMap.sources ?? []).some((src) => src && isTrackablePackageSource(src));
  if (!hasTrackableSource) continue;

  const code = readFileSync(bundlePath, 'utf8');
  const bundleFileUrl = pathToFileURL(bundlePath).href;

  for (const script of scripts) {
    const converted = await convert({
      code,
      sourceMap,
      coverage: { url: bundleFileUrl, functions: script.functions },
      ast: parseBundleAst(code),
    });

    for (const [rawPath, fileCov] of Object.entries(converted)) {
      const absPath = rawPath.startsWith('file://') ? fileURLToPath(rawPath) : resolve(rawPath);
      if (!isTrackablePackageSource(absPath)) continue;

      const repoRelPath = toPosix(relative(repoRoot, absPath));
      const data = typeof fileCov.toJSON === 'function' ? fileCov.toJSON() : fileCov;
      const normalized = normalizeFileCoverage(data, repoRelPath);
      if (normalized.clampedBranches > 0) {
        totalClampedBranches += normalized.clampedBranches;
        clampedByFile.set(repoRelPath, (clampedByFile.get(repoRelPath) ?? 0) + normalized.clampedBranches);
      }
      coverageMap.merge({ [repoRelPath]: normalized.data });
    }
  }
}

mkdirSync(outputDir, { recursive: true });
const reportContext = libReport.createContext({
  dir: outputDir,
  coverageMap,
});
reports.create('lcovonly', { file: 'lcov.info' }).execute(reportContext);
reports.create('text-summary').execute(reportContext);

const files = coverageMap.files().sort();
const builtSources = collectBuiltPackageSources();
console.log(
  `[e2e-coverage] wrote ${toPosix(relative(repoRoot, join(outputDir, 'lcov.info')))} (${files.length}/${builtSources.length} built runtime sources; excludes vendored single-spa/writable-dom)`,
);
if (totalClampedBranches > 0) {
  console.log(
    `[e2e-coverage] clamped ${totalClampedBranches} negative V8 implicit-else branch count(s) across ${clampedByFile.size} file(s)`,
  );
}

const validation = validateCoverageResult({
  files,
  summary: coverageMap.getCoverageSummary(),
  threshold,
  builtSources,
});

if (!validation.ok) {
  for (const err of validation.errors) {
    console.error(`[e2e-coverage] ${err}`);
  }
  if (validation.metricFailures.length > 0) {
    console.error(`[e2e-coverage] Coverage fell below ${threshold}% threshold:`);
    for (const f of validation.metricFailures) {
      console.error(`  ${f.metric}: ${f.pct}% (${f.covered}/${f.total})`);
    }
    for (const file of files) {
      const fileSummary = coverageMap.fileCoverageFor(file).toSummary();
      const missed = COVERAGE_METRICS.filter(
        (metric) => typeof fileSummary[metric].pct !== 'number' || fileSummary[metric].pct < threshold,
      );
      if (missed.length > 0) {
        const detail = missed.map((m) => `${m}=${fileSummary[m].covered}/${fileSummary[m].total}`).join(', ');
        console.error(`  uncovered ${file}: ${detail}`);
      }
    }
  }
  console.error(`[e2e-coverage] Raw coverage files preserved at ${rawDir} for debugging.`);
  process.exit(1);
}

rmSync(rawDir, { recursive: true, force: true });
