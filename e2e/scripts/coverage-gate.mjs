export const REQUIRED_BROWSER_PACKAGES = [
  'packages/qiankun/',
  'packages/loader/',
  'packages/sandbox/',
  'packages/shared/',
  'packages/ui-bindings/shared/',
  'packages/ui-bindings/react/',
  'packages/ui-bindings/vue/',
];

export const UNBUNDLED_SOURCE_ALLOWLIST = new Set([
  // Deprecated in 3.0; unit-tested in prefetch.test.ts (includes requestIdleCallback shim).
  'packages/qiankun/src/apis/prefetch.ts',
  // Benchmark-only helper (not exported by @qiankunjs/loader).
  'packages/loader/src/parser.ts',
  // Unexported legacy utility in @qiankunjs/loader.
  'packages/loader/src/utils.ts',
  // Unexported legacy v2 helper (with IE11 fallback) in @qiankunjs/sandbox.
  'packages/sandbox/src/core/compartment/globalProps.ts',
]);

export const COVERAGE_METRICS = ['statements', 'branches', 'functions', 'lines'];

export function parseCoverageThreshold(rawValue = '100') {
  const threshold = Number(rawValue);
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 100) {
    throw new Error(`[e2e-coverage] Invalid E2E_COVERAGE_THRESHOLD: "${rawValue}" (expected finite number in 0..100)`);
  }
  return threshold;
}

export function normalizeFileCoverage(fileCoverageData, newPath) {
  const b = {};
  let clampedBranches = 0;
  for (const [id, counts] of Object.entries(fileCoverageData.b ?? {})) {
    // ast-v8-to-istanbul computes implicit-else counts via `parentCount - consequentCount` without clamping;
    // when V8 reports a higher count on a child range, clamping negative values to 0 prevents them from
    // cancelling out genuine hits merged from other pages while keeping uncovered (0) branches uncovered.
    b[id] = counts.map((count) => {
      if (count < 0) {
        clampedBranches += 1;
        return 0;
      }
      return count;
    });
  }
  return {
    data: {
      ...fileCoverageData,
      b,
      path: newPath,
    },
    clampedBranches,
  };
}

export function validateCoverageResult({
  files,
  summary,
  threshold,
  requiredPackages = REQUIRED_BROWSER_PACKAGES,
  builtSources = [],
  unbundledAllowlist = UNBUNDLED_SOURCE_ALLOWLIST,
}) {
  const errors = [];
  const fileSet = new Set(files);

  if (files.length === 0) {
    errors.push('Coverage map is empty (0 files collected).');
  }

  for (const pkgPrefix of requiredPackages) {
    if (!files.some((file) => file.startsWith(pkgPrefix))) {
      errors.push(`Missing coverage data for required browser package "${pkgPrefix}".`);
    }
  }

  const missingBuiltSources = builtSources.filter((src) => !fileSet.has(src) && !unbundledAllowlist.has(src)).sort();
  if (missingBuiltSources.length > 0) {
    errors.push(
      `Built runtime source file(s) missing from E2E coverage (possibly tree-shaken / untested): ${missingBuiltSources.join(', ')}`,
    );
  }

  const metricFailures = [];
  if (threshold > 0) {
    for (const metric of COVERAGE_METRICS) {
      const m = summary[metric];
      const pct = m?.pct;
      const total = m?.total ?? 0;
      const covered = m?.covered ?? 0;
      if (total === 0 || typeof pct !== 'number' || !Number.isFinite(pct) || pct < threshold) {
        metricFailures.push({ metric, pct, covered, total });
      }
    }
  }

  return { ok: errors.length === 0 && metricFailures.length === 0, errors, metricFailures, missingBuiltSources };
}
