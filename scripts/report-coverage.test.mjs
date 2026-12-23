import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  normalizeFileCoverage,
  parseCoverageThreshold,
  REQUIRED_BROWSER_PACKAGES,
  UNBUNDLED_SOURCE_ALLOWLIST,
  validateCoverageResult,
} from '../e2e/scripts/coverage-gate.mjs';

describe('e2e coverage gate', () => {
  it('validates threshold bounds and rejects NaN or out-of-range values', () => {
    assert.equal(parseCoverageThreshold('100'), 100);
    assert.equal(parseCoverageThreshold('0'), 0);
    assert.throws(() => parseCoverageThreshold('abc'), /Invalid E2E_COVERAGE_THRESHOLD/);
    assert.throws(() => parseCoverageThreshold('-1'), /Invalid E2E_COVERAGE_THRESHOLD/);
    assert.throws(() => parseCoverageThreshold('101'), /Invalid E2E_COVERAGE_THRESHOLD/);
  });

  it('rejects empty coverage maps with Unknown percentages and missing browser packages', () => {
    const emptySummary = {
      statements: { total: 0, covered: 0, pct: 'Unknown' },
      branches: { total: 0, covered: 0, pct: 'Unknown' },
      functions: { total: 0, covered: 0, pct: 'Unknown' },
      lines: { total: 0, covered: 0, pct: 'Unknown' },
    };
    const res = validateCoverageResult({ files: [], summary: emptySummary, threshold: 100 });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('empty')));
    assert.equal(res.metricFailures.length, 4);

    const partialFiles = REQUIRED_BROWSER_PACKAGES.slice(0, -1).map((p) => `${p}src/index.ts`);
    const fullSummary = {
      statements: { total: 10, covered: 10, pct: 100 },
      branches: { total: 10, covered: 10, pct: 100 },
      functions: { total: 10, covered: 10, pct: 100 },
      lines: { total: 10, covered: 10, pct: 100 },
    };
    const missingPkg = validateCoverageResult({ files: partialFiles, summary: fullSummary, threshold: 100 });
    assert.equal(missingPkg.ok, false);
    assert.ok(missingPkg.errors.some((e) => e.includes('packages/ui-bindings/vue/')));
  });

  it('flags newly added built runtime sources missing from E2E coverage while honoring explicit allowlist', () => {
    const files = REQUIRED_BROWSER_PACKAGES.map((p) => `${p}src/index.ts`);
    const summary = {
      statements: { total: 100, covered: 100, pct: 100 },
      branches: { total: 50, covered: 50, pct: 100 },
      functions: { total: 20, covered: 20, pct: 100 },
      lines: { total: 90, covered: 90, pct: 100 },
    };

    const allowed = validateCoverageResult({
      files,
      summary,
      threshold: 100,
      builtSources: [...files, ...UNBUNDLED_SOURCE_ALLOWLIST],
    });
    assert.equal(allowed.ok, true);

    const missingNew = validateCoverageResult({
      files,
      summary,
      threshold: 100,
      builtSources: [...files, 'packages/qiankun/src/apis/newUntestedApi.ts'],
    });
    assert.equal(missingNew.ok, false);
    assert.deepEqual(missingNew.missingBuiltSources, ['packages/qiankun/src/apis/newUntestedApi.ts']);
  });

  it('clamps negative implicit-else branch counts to 0 without turning 0 into covered', () => {
    const { data, clampedBranches } = normalizeFileCoverage(
      { b: { 0: [-1, 0], 1: [-2, 3], 2: [1, 2] } },
      'packages/shared/src/a.ts',
    );
    assert.equal(clampedBranches, 2);
    assert.deepEqual(data.b, { 0: [0, 0], 1: [0, 3], 2: [1, 2] });
    assert.equal(data.path, 'packages/shared/src/a.ts');
  });

  it('passes when all required browser packages are present and metrics meet threshold', () => {
    const files = REQUIRED_BROWSER_PACKAGES.map((p) => `${p}src/index.ts`);
    const summary = {
      statements: { total: 100, covered: 100, pct: 100 },
      branches: { total: 50, covered: 50, pct: 100 },
      functions: { total: 20, covered: 20, pct: 100 },
      lines: { total: 90, covered: 90, pct: 100 },
    };
    const res = validateCoverageResult({ files, summary, threshold: 100 });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.metricFailures, []);
  });
});
