import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_PERFORMANCE_THRESHOLDS,
  SANDBOX_HOTPATH_DEFAULTS,
  evaluateSandboxHotpathGates,
  parseSandboxHotpathOptions,
  renderSandboxHotpathSummary,
} from '../src/sandbox-hotpath-gates.mjs';

function timing(medianMs, p95Ms = medianMs) {
  return { medianMs, p95Ms, samplesMs: [medianMs] };
}

function createPassingMeasurement() {
  return {
    esm: {
      graphs: {
        clean100: {
          allBlobCountsMatchFormula: true,
          allRunsMatchExports: true,
          compileCount: 111,
          maxBlobsCreated: 112,
          maxCompileCount: 111,
          maxProbeImportCount: 0,
          minRebuildCount: 0,
          native: timing(25.0, 27.0),
          probeImportCount: 0,
          ratio: 1.85,
          rebuildCount: 0,
          sandbox: timing(46.25, 49.0),
          stages: {
            collectGraphMs: 22.0,
            compileCpuMs: 7.2,
            executeModuleMs: 11.0,
            flushImportMapMs: 0.4,
            probeModulesMs: 0.0,
          },
          totalBlobsCreated: 112,
          totalModules: 111,
        },
        collide100: {
          allBlobCountsMatchFormula: true,
          allRunsMatchExports: true,
          compileCount: 111,
          maxBlobsCreated: 172,
          maxCompileCount: 111,
          maxProbeImportCount: 60,
          minRebuildCount: 40,
          native: timing(26.0, 28.0),
          probeImportCount: 60,
          ratio: 2.38,
          rebuildCount: 40,
          sandbox: timing(62.0, 66.0),
          stages: {
            collectGraphMs: 23.0,
            compileCpuMs: 7.5,
            executeModuleMs: 12.0,
            flushImportMapMs: 0.4,
            probeModulesMs: 14.0,
          },
          totalBlobsCreated: 172,
          totalModules: 111,
        },
      },
      invariants: {
        sourcemapNoBase64GlobalLeakage: true,
        sourcemapShiftedCommentValid: true,
      },
      sourcemap300: {
        avgMapPayloadBytes: 9100,
        deltaMs: 10.2,
        legacyRemapControl: timing(84.5, 88.0),
        moduleCount: 300,
        plain: timing(2.1, 2.3),
        vsLegacyRatio: 0.12,
        withMap: timing(12.3, 13.5),
      },
    },
    runtime: {
      benchmarks: {
        docCreate_20k: {
          classic: timing(5.3, 5.5),
          esm: timing(5.5, 5.8),
          native: timing(4.3, 4.5),
        },
        realisticDomRender_10k: {
          classic: timing(9.0, 9.4),
          esm: timing(8.9, 9.3),
          native: timing(8.2, 8.5),
        },
        windowAppRead_500k: {
          classic: timing(15.2, 15.6),
          esm: timing(14.6, 15.0),
          native: timing(0.2, 0.3),
        },
        windowAppWrite_500k: {
          classic: timing(10.8, 11.1),
          esm: timing(9.8, 10.1),
          native: timing(0.2, 0.3),
        },
        windowAtobCall_50k: {
          classic: timing(9.5, 9.9),
          esm: timing(9.1, 9.5),
          native: timing(3.2, 3.4),
        },
        windowNativeProp_50k: {
          classic: timing(11.4, 11.8),
          esm: timing(10.7, 11.1),
          native: timing(0.05, 0.08),
        },
      },
      invariants: {
        docCreateElementIdentityClassic: true,
        docCreateElementIdentityEsm: true,
        docQuerySelectorIdentityClassic: true,
        docQuerySelectorIdentityEsm: true,
        windowAtobLengthZeroClassic: true,
        windowAtobLengthZeroEsm: true,
        windowSetTimeoutLengthZeroClassic: true,
        windowSetTimeoutLengthZeroEsm: true,
      },
    },
    style: {
      benchmarks: {
        anim300kbFullTokenizeControl: timing(17.8, 18.5),
        anim300kbNamespace: timing(2.6, 3.1),
        cssom1000Anim: timing(2.2, 2.5),
        cssom1000Native: timing(0.6, 0.7),
        cssom1000Remount: timing(1.1, 1.3),
        importPrefetch: {
          ...timing(34.2, 36.0),
          serialBaselineMs: 180,
        },
        tailwindIconfontNamespaceOnly: timing(0.05, 0.07),
        tailwindIconfontTranspile: timing(0.3, 0.35),
      },
      invariants: {
        animRewriteVerified: true,
        cssomNoDoubleScope: true,
        importPrefetchOrderPreserved: true,
        scopedRuleFastPathIdentity: true,
        tailwindIconfontFastPathIdentity: true,
      },
      sizes: {
        animCssBytes: 307200,
        tailwindIconfontBytes: 307200,
      },
    },
  };
}

test('parseSandboxHotpathOptions parses defaults, check flags, and overrides', () => {
  assert.deepEqual(parseSandboxHotpathOptions([]), SANDBOX_HOTPATH_DEFAULTS);
  assert.deepEqual(
    parseSandboxHotpathOptions([
      '--check',
      '--runs=5',
      '--warmup=2',
      '--esm-runs=2',
      '--summary-file=summary.md',
      '--json-file=result.json',
      '--timeout=45000',
    ]),
    {
      ...SANDBOX_HOTPATH_DEFAULTS,
      check: true,
      esmRuns: 2,
      jsonFile: 'result.json',
      runs: 5,
      summaryFile: 'summary.md',
      timeoutMs: 45_000,
      warmup: 2,
    },
  );
  assert.equal(parseSandboxHotpathOptions(['--check=false']).check, false);
  assert.equal(parseSandboxHotpathOptions(['--check', '--no-check']).check, false);
  assert.equal(parseSandboxHotpathOptions(['--', '--check']).check, true);
});

test('parseSandboxHotpathOptions rejects unknown options and invalid values', () => {
  assert.throws(() => parseSandboxHotpathOptions(['--unknown=1']), /unknown option: --unknown/u);
  assert.throws(() => parseSandboxHotpathOptions(['--runs=0']), /runs must be a positive integer/u);
  assert.throws(() => parseSandboxHotpathOptions(['--check=maybe']), /check must be true or false/u);
  assert.throws(() => parseSandboxHotpathOptions(['positional']), /unrecognized argument: positional/u);
});

test('evaluateSandboxHotpathGates accepts healthy post-optimization measurements', () => {
  const evaluation = evaluateSandboxHotpathGates(createPassingMeasurement());

  assert.equal(evaluation.passed, true);
  assert.equal(evaluation.structuralPassed, true);
  assert.equal(evaluation.performancePassed, true);
  assert.deepEqual(evaluation.failures, []);
  assert.equal(evaluation.structural.length, 13);
  assert.equal(evaluation.performance.length, Object.keys(DEFAULT_PERFORMANCE_THRESHOLDS).length);
});

test('evaluateSandboxHotpathGates fails immediately on any structural invariant regression', () => {
  const mutations = [
    ['doc_createElement_identity', (m) => (m.runtime.invariants.docCreateElementIdentityEsm = false)],
    ['doc_querySelector_identity', (m) => (m.runtime.invariants.docQuerySelectorIdentityClassic = false)],
    ['window_atob_length_zero', (m) => (m.runtime.invariants.windowAtobLengthZeroClassic = false)],
    ['window_setTimeout_length_zero', (m) => (m.runtime.invariants.windowSetTimeoutLengthZeroEsm = false)],
    ['css_tailwind_iconfont_fastpath_identity', (m) => (m.style.invariants.tailwindIconfontFastPathIdentity = false)],
    ['css_import_prefetch_order_preserved', (m) => (m.style.invariants.importPrefetchOrderPreserved = false)],
    ['esm_sourcemap_no_base64_leakage', (m) => (m.esm.invariants.sourcemapNoBase64GlobalLeakage = false)],
    ['esm_100_clean_zero_probes', (m) => (m.esm.graphs.clean100.maxProbeImportCount = 1)],
    ['esm_100_clean_exact_blobs', (m) => (m.esm.graphs.clean100.maxBlobsCreated = 212)],
    ['esm_100_collide_zero_recompiles', (m) => (m.esm.graphs.collide100.maxCompileCount = 151)],
    ['esm_100_collide_zero_intermediate_blobs', (m) => (m.esm.graphs.collide100.totalBlobsCreated = 212)],
  ];

  for (const [expectedId, mutate] of mutations) {
    const sample = createPassingMeasurement();
    mutate(sample);
    const evaluation = evaluateSandboxHotpathGates(sample);
    assert.equal(evaluation.passed, false, `expected ${expectedId} to fail`);
    assert.equal(evaluation.structuralPassed, false, `expected structural failure for ${expectedId}`);
    assert.ok(
      evaluation.failures.some((failure) => failure.includes(`[structural:${expectedId}]`)),
      `expected failure entry for ${expectedId}, got: ${evaluation.failures.join('; ')}`,
    );
  }
});

test('evaluateSandboxHotpathGates catches pre-optimization performance regressions across all layers', () => {
  const regressions = [
    ['windowAppWrite_esm_vs_classic_ratio', (m) => (m.runtime.benchmarks.windowAppWrite_500k.esm = timing(85.0))],
    [
      'realisticDomRender_classic_vs_native_ratio',
      (m) => (m.runtime.benchmarks.realisticDomRender_10k.classic = timing(15.0)),
    ],
    ['realisticDomRender_esm_vs_native_ratio', (m) => (m.runtime.benchmarks.realisticDomRender_10k.esm = timing(15.0))],
    ['windowNativeProp_vs_appRead_ratio', (m) => (m.runtime.benchmarks.windowNativeProp_50k.classic = timing(100.0))],
    ['css_tailwind_iconfont_no_anim_ms', (m) => (m.style.benchmarks.tailwindIconfontTranspile = timing(17.6))],
    ['css_anim_300kb_vs_full_tokenize_ratio', (m) => (m.style.benchmarks.anim300kbNamespace = timing(17.0))],
    ['cssom_1000_remount_vs_native_ratio', (m) => (m.style.benchmarks.cssom1000Remount = timing(5.0))],
    ['cssom_1000_anim_vs_native_ratio', (m) => (m.style.benchmarks.cssom1000Anim = timing(7.3))],
    ['css_import_prefetch_parallel_ratio', (m) => (m.style.benchmarks.importPrefetch.medianMs = 185.0)],
    ['esm_100_clean_vs_native_ratio', (m) => (m.esm.graphs.clean100.sandbox = timing(80.0))],
    ['esm_300_sourcemap_vs_legacy_ratio', (m) => (m.esm.sourcemap300.deltaMs = 82.0)],
  ];

  for (const [expectedId, mutate] of regressions) {
    const sample = createPassingMeasurement();
    mutate(sample);
    const evaluation = evaluateSandboxHotpathGates(sample);
    assert.equal(evaluation.passed, false, `expected ${expectedId} to fail`);
    assert.equal(evaluation.performancePassed, false, `expected performance failure for ${expectedId}`);
    assert.ok(
      evaluation.failures.some((failure) => failure.includes(`[perf:${expectedId}]`)),
      `expected failure entry for ${expectedId}, got: ${evaluation.failures.join('; ')}`,
    );
  }
});

test('evaluateSandboxHotpathGates rejects missing sections or invalid threshold overrides', () => {
  assert.throws(() => evaluateSandboxHotpathGates(null), /measurement object is required/u);
  assert.throws(() => evaluateSandboxHotpathGates({}), /must include runtime, style, and esm/u);
  assert.throws(
    () => evaluateSandboxHotpathGates(createPassingMeasurement(), { esm_100_clean_vs_native_ratio: 0 }),
    /invalid performance threshold/u,
  );
});

test('renderSandboxHotpathSummary outputs crisp Markdown tables and failure diagnostics', () => {
  const measurement = createPassingMeasurement();
  const passingEval = evaluateSandboxHotpathGates(measurement);
  const metadata = {
    arch: 'arm64',
    browserVersion: '136.0.0.0',
    commit: 'e1e44a84b71e0ffde6377274bc328a719bac4385',
    dirty: false,
    elapsedMs: 14_200,
    nodeVersion: 'v24.14.0',
    platform: 'darwin',
  };

  const passMd = renderSandboxHotpathSummary({ evaluation: passingEval, measurement, metadata });
  assert.match(passMd, /Verdict: \*\*PASS\*\*/u);
  assert.match(passMd, /## Structural Invariants/u);
  assert.match(passMd, /## Performance Gates/u);
  assert.match(passMd, /\| `100` clean \(111 mods\) \| 25\.00 \| 46\.25 \| 1\.85x \| 0 \| 111 \| 0 \| 112 \|/u);
  assert.doesNotMatch(passMd, /## Failures/u);

  const failedMeasurement = createPassingMeasurement();
  failedMeasurement.esm.graphs.clean100.maxProbeImportCount = 5;
  const failEval = evaluateSandboxHotpathGates(failedMeasurement);
  const failMd = renderSandboxHotpathSummary({ evaluation: failEval, measurement: failedMeasurement, metadata });
  assert.match(failMd, /Verdict: \*\*FAIL\*\*/u);
  assert.match(failMd, /## Failures/u);
  assert.match(failMd, /\[structural:esm_100_clean_zero_probes\]/u);
});
