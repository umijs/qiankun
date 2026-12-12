export const SANDBOX_HOTPATH_DEFAULTS = {
  check: false,
  esmRuns: 5,
  importCount: 6,
  importDelayMs: 30,
  importRuns: 3,
  jsonFile: null,
  runs: 7,
  sourcemapRuns: 5,
  sourcemapWarmup: 2,
  styleRuns: 7,
  styleWarmup: 3,
  summaryFile: null,
  timeoutMs: 60_000,
  warmup: 3,
};

/**
 * Performance regression gates calibrated for both local developer machines and
 * GitHub Actions `ubuntu-24.04` shared runners:
 * - Prefer same-process relative ratios so CPU frequency/VM variance cancels out.
 * - Use generous ceilings only where a fast-path collapses work to sub-millisecond.
 */
export const DEFAULT_PERFORMANCE_THRESHOLDS = {
  css_anim_300kb_vs_full_tokenize_ratio: 0.45,
  css_import_prefetch_parallel_ratio: 0.55,
  css_tailwind_iconfont_no_anim_ms: 2.0,
  cssom_1000_anim_vs_native_ratio: 7.5,
  cssom_1000_remount_vs_native_ratio: 5.5,
  esm_100_clean_vs_native_ratio: 2.85,
  esm_300_sourcemap_vs_legacy_ratio: 0.45,
  realisticDomRender_classic_vs_native_ratio: 1.65,
  realisticDomRender_esm_vs_native_ratio: 1.65,
  windowAppWrite_esm_vs_classic_ratio: 2.0,
  windowNativeProp_vs_appRead_ratio: 7.0,
};

function parsePositiveInt(name, raw) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function parseBooleanFlag(name, raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${name} must be true or false`);
}

export function parseSandboxHotpathOptions(args) {
  const options = { ...SANDBOX_HOTPATH_DEFAULTS };
  for (const arg of args) {
    if (arg === '--') {
      continue;
    }
    if (arg === '--check') {
      options.check = true;
      continue;
    }
    if (arg === '--no-check') {
      options.check = false;
      continue;
    }
    const match = /^--([a-z-]+)=(.+)$/u.exec(arg);
    if (!match) {
      throw new Error(`unrecognized argument: ${arg}`);
    }
    const [, name, value] = match;
    if (name === 'check') options.check = parseBooleanFlag('check', value);
    else if (name === 'runs') options.runs = parsePositiveInt('runs', value);
    else if (name === 'warmup') options.warmup = parsePositiveInt('warmup', value);
    else if (name === 'style-runs') options.styleRuns = parsePositiveInt('style-runs', value);
    else if (name === 'style-warmup') options.styleWarmup = parsePositiveInt('style-warmup', value);
    else if (name === 'esm-runs') options.esmRuns = parsePositiveInt('esm-runs', value);
    else if (name === 'import-runs') options.importRuns = parsePositiveInt('import-runs', value);
    else if (name === 'import-delay') options.importDelayMs = parsePositiveInt('import-delay', value);
    else if (name === 'sourcemap-runs') options.sourcemapRuns = parsePositiveInt('sourcemap-runs', value);
    else if (name === 'sourcemap-warmup') options.sourcemapWarmup = parsePositiveInt('sourcemap-warmup', value);
    else if (name === 'timeout') options.timeoutMs = parsePositiveInt('timeout', value);
    else if (name === 'summary-file') options.summaryFile = value;
    else if (name === 'json-file') options.jsonFile = value;
    else throw new Error(`unknown option: --${name}`);
  }
  return options;
}

function safeRatio(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) return Number.NaN;
  return numerator / Math.max(denominator, 0.05);
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function formatValue(value, unit) {
  if (!Number.isFinite(value)) return 'NaN';
  if (unit === 'x') return `${value.toFixed(2)}x`;
  if (unit === 'ms') return `${value.toFixed(2)}ms`;
  return String(value);
}

function formatThreshold(threshold, unit) {
  if (unit === 'x') return `<= ${threshold.toFixed(2)}x`;
  if (unit === 'ms') return `<= ${threshold.toFixed(2)}ms`;
  return `<= ${threshold}`;
}

export function evaluateSandboxHotpathGates(measurement, thresholdOverrides = {}) {
  if (!measurement || typeof measurement !== 'object') {
    throw new Error('measurement object is required');
  }
  const { runtime, style, esm } = measurement;
  if (!runtime || !style || !esm) {
    throw new Error('measurement must include runtime, style, and esm sections');
  }

  const thresholds = { ...DEFAULT_PERFORMANCE_THRESHOLDS, ...thresholdOverrides };
  for (const [key, value] of Object.entries(thresholds)) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`invalid performance threshold for ${key}: ${value}`);
    }
  }

  const rtInv = runtime.invariants;
  const stInv = style.invariants;
  const esmInv = esm.invariants;
  const clean100 = esm.graphs.clean100;
  const collide100 = esm.graphs.collide100;

  const structural = [
    {
      actual: `classic=${rtInv.docCreateElementIdentityClassic}, esm=${rtInv.docCreateElementIdentityEsm}`,
      expected: 'true (both)',
      id: 'doc_createElement_identity',
      label: 'document.createElement === document.createElement',
      layer: 'L1',
      passed: rtInv.docCreateElementIdentityClassic === true && rtInv.docCreateElementIdentityEsm === true,
    },
    {
      actual: `classic=${rtInv.docQuerySelectorIdentityClassic}, esm=${rtInv.docQuerySelectorIdentityEsm}`,
      expected: 'true (both)',
      id: 'doc_querySelector_identity',
      label: 'document.querySelector === document.querySelector',
      layer: 'L1',
      passed: rtInv.docQuerySelectorIdentityClassic === true && rtInv.docQuerySelectorIdentityEsm === true,
    },
    {
      actual: `classic=${rtInv.windowAtobLengthZeroClassic}, esm=${rtInv.windowAtobLengthZeroEsm}`,
      expected: 'length === 0 (both)',
      id: 'window_atob_length_zero',
      label: 'window.atob.length === 0',
      layer: 'L1',
      passed: rtInv.windowAtobLengthZeroClassic === true && rtInv.windowAtobLengthZeroEsm === true,
    },
    {
      actual: `classic=${rtInv.windowSetTimeoutLengthZeroClassic}, esm=${rtInv.windowSetTimeoutLengthZeroEsm}`,
      expected: 'length === 0 (both)',
      id: 'window_setTimeout_length_zero',
      label: 'window.setTimeout.length === 0',
      layer: 'L1',
      passed: rtInv.windowSetTimeoutLengthZeroClassic === true && rtInv.windowSetTimeoutLengthZeroEsm === true,
    },
    {
      actual: String(stInv.tailwindIconfontFastPathIdentity),
      expected: 'exact string identity (===)',
      id: 'css_tailwind_iconfont_fastpath_identity',
      label: 'namespaceAnimations(tailwindIconfontNoAnimCss) === input',
      layer: 'L2',
      passed: stInv.tailwindIconfontFastPathIdentity === true,
    },
    {
      actual: String(stInv.scopedRuleFastPathIdentity),
      expected: 'exact string identity (===)',
      id: 'css_scoped_rule_fastpath_identity',
      label: 'transpileStyleRule(alreadyScopedRule) === input',
      layer: 'L2',
      passed: stInv.scopedRuleFastPathIdentity === true,
    },
    {
      actual: `animRewrite=${stInv.animRewriteVerified}, noDoubleScope=${stInv.cssomNoDoubleScope}`,
      expected: 'true (both)',
      id: 'css_transpile_semantics',
      label: 'CSS animation rewrite & no double @scope',
      layer: 'L2',
      passed: stInv.animRewriteVerified === true && stInv.cssomNoDoubleScope === true,
    },
    {
      actual: String(stInv.importPrefetchOrderPreserved),
      expected: 'true',
      id: 'css_import_prefetch_order_preserved',
      label: 'Sibling @import concurrent prefetch preserves cascade order',
      layer: 'L2',
      passed: stInv.importPrefetchOrderPreserved === true,
    },
    {
      actual: `noLeak=${esmInv.sourcemapNoBase64GlobalLeakage}, validComment=${esmInv.sourcemapShiftedCommentValid}`,
      expected: 'true (both)',
      id: 'esm_sourcemap_no_base64_leakage',
      label: 'Inline Base64 SourceMap does not leak globals into destructuring',
      layer: 'L3',
      passed: esmInv.sourcemapNoBase64GlobalLeakage === true && esmInv.sourcemapShiftedCommentValid === true,
    },
    {
      actual: `probes=${clean100.maxProbeImportCount}, exportsMatch=${clean100.allRunsMatchExports}`,
      expected: 'probes === 0 & exports match',
      id: 'esm_100_clean_zero_probes',
      label: '100-module clean ESM graph runs 0 probes',
      layer: 'L4',
      passed: clean100.maxProbeImportCount === 0 && clean100.allRunsMatchExports === true,
    },
    {
      actual: `blobs=${clean100.maxBlobsCreated} (expected ${clean100.totalModules + 1})`,
      expected: `totalModules + 1 (${clean100.totalModules + 1})`,
      id: 'esm_100_clean_exact_blobs',
      label: '100-module clean ESM graph creates exact totalModules + 1 Blobs',
      layer: 'L4',
      passed:
        clean100.maxBlobsCreated === clean100.totalModules + 1 &&
        clean100.allBlobCountsMatchFormula === true &&
        clean100.totalModules > 0,
    },
    {
      actual: `compile=${collide100.maxCompileCount}, rebuilds=${collide100.minRebuildCount}, modules=${collide100.totalModules}`,
      expected: `compile === ${collide100.totalModules} & rebuilds > 0`,
      id: 'esm_100_collide_zero_recompiles',
      label: '100-module colliding ESM graph has 0 re-compiles on rebuild',
      layer: 'L3',
      passed:
        collide100.maxCompileCount === collide100.totalModules &&
        collide100.minRebuildCount > 0 &&
        collide100.allRunsMatchExports === true,
    },
    {
      actual: `blobs=${collide100.totalBlobsCreated}, probes=${collide100.probeImportCount}, allMatch=${collide100.allBlobCountsMatchFormula}`,
      expected: `totalModules + 1 + probeImportCount (${collide100.totalModules + 1 + collide100.probeImportCount})`,
      id: 'esm_100_collide_zero_intermediate_blobs',
      label: '100-module colliding ESM graph creates 0 intermediate Blobs',
      layer: 'L3',
      passed:
        collide100.allBlobCountsMatchFormula === true &&
        collide100.probeImportCount > 0 &&
        collide100.totalBlobsCreated === collide100.totalModules + 1 + collide100.probeImportCount,
    },
  ];

  const rt = runtime.benchmarks;
  const st = style.benchmarks;
  const sm = esm.sourcemap300;

  // Derived performance metrics
  const windowAppWriteEsmVsClassic = round2(
    safeRatio(rt.windowAppWrite_500k.esm.medianMs, rt.windowAppWrite_500k.classic.medianMs),
  );
  const realisticDomClassicVsNative = round2(
    safeRatio(rt.realisticDomRender_10k.classic.medianMs, rt.realisticDomRender_10k.native.medianMs),
  );
  const realisticDomEsmVsNative = round2(
    safeRatio(rt.realisticDomRender_10k.esm.medianMs, rt.realisticDomRender_10k.native.medianMs),
  );

  // windowNativeProp_50k performs 100k gets (setTimeout + HTMLElement × 50k);
  // windowAppRead_500k performs 500k gets. Compare per-op latency (ns/op).
  const nativePropClassicNs = rt.windowNativeProp_50k.classic.medianMs * 10;
  const nativePropEsmNs = rt.windowNativeProp_50k.esm.medianMs * 10;
  const appReadClassicNs = rt.windowAppRead_500k.classic.medianMs * 2;
  const appReadEsmNs = rt.windowAppRead_500k.esm.medianMs * 2;
  const nativePropVsAppReadRatio = round2(
    Math.max(safeRatio(nativePropClassicNs, appReadClassicNs), safeRatio(nativePropEsmNs, appReadEsmNs)),
  );

  const tailwindNoAnimMs = round2(st.tailwindIconfontTranspile.medianMs);
  const anim300kbVsFullTokenizeRatio = round2(
    safeRatio(st.anim300kbNamespace.medianMs, st.anim300kbFullTokenizeControl.medianMs),
  );
  const cssomRemountVsNativeRatio = round2(safeRatio(st.cssom1000Remount.medianMs, st.cssom1000Native.medianMs));
  const cssomAnimVsNativeRatio = round2(safeRatio(st.cssom1000Anim.medianMs, st.cssom1000Native.medianMs));
  const importPrefetchParallelRatio = round2(safeRatio(st.importPrefetch.medianMs, st.importPrefetch.serialBaselineMs));
  const esm100CleanVsNativeRatio = round2(safeRatio(clean100.sandbox.medianMs, clean100.native.medianMs));
  const esm300SourcemapVsLegacyRatio = round2(safeRatio(sm.deltaMs, sm.legacyRemapControl.medianMs));

  const performanceSpecs = [
    {
      actual: windowAppWriteEsmVsClassic,
      detail: `ESM ${rt.windowAppWrite_500k.esm.medianMs.toFixed(2)}ms vs Classic ${rt.windowAppWrite_500k.classic.medianMs.toFixed(2)}ms`,
      id: 'windowAppWrite_esm_vs_classic_ratio',
      label: 'ESM vs Classic non-dunder window writes (500k)',
      layer: 'L3',
      unit: 'x',
    },
    {
      actual: realisticDomClassicVsNative,
      detail: `Classic ${rt.realisticDomRender_10k.classic.medianMs.toFixed(2)}ms vs Native ${rt.realisticDomRender_10k.native.medianMs.toFixed(2)}ms`,
      id: 'realisticDomRender_classic_vs_native_ratio',
      label: 'Classic vs Native realistic DOM render (10k rows)',
      layer: 'L1',
      unit: 'x',
    },
    {
      actual: realisticDomEsmVsNative,
      detail: `ESM ${rt.realisticDomRender_10k.esm.medianMs.toFixed(2)}ms vs Native ${rt.realisticDomRender_10k.native.medianMs.toFixed(2)}ms`,
      id: 'realisticDomRender_esm_vs_native_ratio',
      label: 'ESM vs Native realistic DOM render (10k rows)',
      layer: 'L1',
      unit: 'x',
    },
    {
      actual: nativePropVsAppReadRatio,
      detail: `Classic ${nativePropClassicNs.toFixed(0)}/${appReadClassicNs.toFixed(0)} ns/op, ESM ${nativePropEsmNs.toFixed(0)}/${appReadEsmNs.toFixed(0)} ns/op`,
      id: 'windowNativeProp_vs_appRead_ratio',
      label: 'Native global prop get vs app prop read (per-op)',
      layer: 'L1',
      unit: 'x',
    },
    {
      actual: tailwindNoAnimMs,
      detail: `${Math.round(style.sizes.tailwindIconfontBytes / 1024)}KB, ns-only ${st.tailwindIconfontNamespaceOnly.medianMs.toFixed(2)}ms`,
      id: 'css_tailwind_iconfont_no_anim_ms',
      label: '300KB Tailwind + iconfont (no-anim) transpile CPU',
      layer: 'L2',
      unit: 'ms',
    },
    {
      actual: anim300kbVsFullTokenizeRatio,
      detail: `Slice scanner ${st.anim300kbNamespace.medianMs.toFixed(2)}ms vs full-tokenize ${st.anim300kbFullTokenizeControl.medianMs.toFixed(2)}ms`,
      id: 'css_anim_300kb_vs_full_tokenize_ratio',
      label: '300KB animated CSS scanner vs full-tokenize control',
      layer: 'L2',
      unit: 'x',
    },
    {
      actual: cssomRemountVsNativeRatio,
      detail: `Remount ${st.cssom1000Remount.medianMs.toFixed(2)}ms vs Native ${st.cssom1000Native.medianMs.toFixed(2)}ms (1k rules)`,
      id: 'cssom_1000_remount_vs_native_ratio',
      label: 'CSSOM 1,000 already-@scope warm remount vs Native',
      layer: 'L2',
      unit: 'x',
    },
    {
      actual: cssomAnimVsNativeRatio,
      detail: `Anim ${st.cssom1000Anim.medianMs.toFixed(2)}ms vs Native ${st.cssom1000Native.medianMs.toFixed(2)}ms (1k rules)`,
      id: 'cssom_1000_anim_vs_native_ratio',
      label: 'CSSOM 1,000 animated rules vs Native',
      layer: 'L2',
      unit: 'x',
    },
    {
      actual: importPrefetchParallelRatio,
      detail: `Elapsed ${st.importPrefetch.medianMs.toFixed(2)}ms vs serial ${st.importPrefetch.serialBaselineMs}ms`,
      id: 'css_import_prefetch_parallel_ratio',
      label: 'Sibling @import concurrent prefetch vs serial baseline',
      layer: 'L2',
      unit: 'x',
    },
    {
      actual: esm100CleanVsNativeRatio,
      detail: `Sandbox ${clean100.sandbox.medianMs.toFixed(2)}ms vs Native ${clean100.native.medianMs.toFixed(2)}ms (${clean100.totalModules} mods)`,
      id: 'esm_100_clean_vs_native_ratio',
      label: '100-module clean ESM graph Sandbox vs Native',
      layer: 'L4',
      unit: 'x',
    },
    {
      actual: esm300SourcemapVsLegacyRatio,
      detail: `Delta ${sm.deltaMs.toFixed(2)}ms (with ${sm.withMap.medianMs.toFixed(2)}ms - plain ${sm.plain.medianMs.toFixed(2)}ms) vs legacy ${sm.legacyRemapControl.medianMs.toFixed(2)}ms`,
      id: 'esm_300_sourcemap_vs_legacy_ratio',
      label: '300-module inline Base64 SourceMap delta vs legacy',
      layer: 'L3',
      unit: 'x',
    },
  ];

  const performance = performanceSpecs.map((spec) => {
    const threshold = thresholds[spec.id];
    const passed = Number.isFinite(spec.actual) && spec.actual <= threshold;
    return {
      ...spec,
      passed,
      threshold,
    };
  });

  const failures = [
    ...structural
      .filter((item) => !item.passed)
      .map((item) => `[structural:${item.id}] ${item.label}: observed ${item.actual}, expected ${item.expected}`),
    ...performance
      .filter((item) => !item.passed)
      .map(
        (item) =>
          `[perf:${item.id}] ${item.label}: measured ${formatValue(item.actual, item.unit)} exceeds ${formatThreshold(item.threshold, item.unit)} (${item.detail})`,
      ),
  ];

  const structuralPassed = structural.every((item) => item.passed);
  const performancePassed = performance.every((item) => item.passed);

  return {
    failures,
    passed: structuralPassed && performancePassed,
    performance,
    performancePassed,
    structural,
    structuralPassed,
  };
}

export function renderSandboxHotpathSummary({ evaluation, measurement, metadata }) {
  const rt = measurement.runtime.benchmarks;
  const clean100 = measurement.esm.graphs.clean100;
  const collide100 = measurement.esm.graphs.collide100;

  const lines = [
    '# Sandbox Hotpath Performance Regression Gate',
    '',
    `- Verdict: **${evaluation.passed ? 'PASS' : 'FAIL'}** (Structural: **${evaluation.structuralPassed ? 'PASS' : 'FAIL'}**, Performance: **${evaluation.performancePassed ? 'PASS' : 'FAIL'}**)`,
    `- Commit: \`${metadata.commit.slice(0, 12)}\`${metadata.dirty ? ' (dirty)' : ''}`,
    `- Browser: Chromium ${metadata.browserVersion} · Node ${metadata.nodeVersion} · ${metadata.platform}/${metadata.arch}`,
    `- Elapsed: ${(metadata.elapsedMs / 1000).toFixed(1)}s`,
    '',
    '## Structural Invariants (Zero-Flake Hard Gates)',
    '',
    '| Layer | Invariant | Observed | Expected | Status |',
    '| --- | --- | --- | --- | --- |',
  ];

  for (const item of evaluation.structural) {
    lines.push(
      `| ${item.layer} | ${item.label} (\`${item.id}\`) | ${item.actual} | ${item.expected} | ${item.passed ? 'PASS' : 'FAIL'} |`,
    );
  }

  lines.push(
    '',
    '## Performance Gates (Native vs Sandbox / Relative Ratios)',
    '',
    '| Layer | Metric | Measured | Gate | Context | Status |',
    '| --- | --- | ---: | ---: | --- | --- |',
  );

  for (const item of evaluation.performance) {
    lines.push(
      `| ${item.layer} | ${item.label} | ${formatValue(item.actual, item.unit)} | ${formatThreshold(item.threshold, item.unit)} | ${item.detail} | ${item.passed ? 'PASS' : 'FAIL'} |`,
    );
  }

  lines.push(
    '',
    '## Runtime & ESM Detail (Median / P95 ms)',
    '',
    '| Workload | Native | Classic | ESM |',
    '| --- | ---: | ---: | ---: |',
    `| \`windowAppRead_500k\` | ${rt.windowAppRead_500k.native.medianMs.toFixed(2)} / ${rt.windowAppRead_500k.native.p95Ms.toFixed(2)} | ${rt.windowAppRead_500k.classic.medianMs.toFixed(2)} / ${rt.windowAppRead_500k.classic.p95Ms.toFixed(2)} | ${rt.windowAppRead_500k.esm.medianMs.toFixed(2)} / ${rt.windowAppRead_500k.esm.p95Ms.toFixed(2)} |`,
    `| \`windowAppWrite_500k\` (non-dunder) | ${rt.windowAppWrite_500k.native.medianMs.toFixed(2)} / ${rt.windowAppWrite_500k.native.p95Ms.toFixed(2)} | ${rt.windowAppWrite_500k.classic.medianMs.toFixed(2)} / ${rt.windowAppWrite_500k.classic.p95Ms.toFixed(2)} | ${rt.windowAppWrite_500k.esm.medianMs.toFixed(2)} / ${rt.windowAppWrite_500k.esm.p95Ms.toFixed(2)} |`,
    `| \`windowNativeProp_50k\` | ${rt.windowNativeProp_50k.native.medianMs.toFixed(2)} / ${rt.windowNativeProp_50k.native.p95Ms.toFixed(2)} | ${rt.windowNativeProp_50k.classic.medianMs.toFixed(2)} / ${rt.windowNativeProp_50k.classic.p95Ms.toFixed(2)} | ${rt.windowNativeProp_50k.esm.medianMs.toFixed(2)} / ${rt.windowNativeProp_50k.esm.p95Ms.toFixed(2)} |`,
    `| \`windowAtobCall_50k\` | ${rt.windowAtobCall_50k.native.medianMs.toFixed(2)} / ${rt.windowAtobCall_50k.native.p95Ms.toFixed(2)} | ${rt.windowAtobCall_50k.classic.medianMs.toFixed(2)} / ${rt.windowAtobCall_50k.classic.p95Ms.toFixed(2)} | ${rt.windowAtobCall_50k.esm.medianMs.toFixed(2)} / ${rt.windowAtobCall_50k.esm.p95Ms.toFixed(2)} |`,
    `| \`docCreate_20k\` | ${rt.docCreate_20k.native.medianMs.toFixed(2)} / ${rt.docCreate_20k.native.p95Ms.toFixed(2)} | ${rt.docCreate_20k.classic.medianMs.toFixed(2)} / ${rt.docCreate_20k.classic.p95Ms.toFixed(2)} | ${rt.docCreate_20k.esm.medianMs.toFixed(2)} / ${rt.docCreate_20k.esm.p95Ms.toFixed(2)} |`,
    `| \`realisticDomRender_10k\` | ${rt.realisticDomRender_10k.native.medianMs.toFixed(2)} / ${rt.realisticDomRender_10k.native.p95Ms.toFixed(2)} | ${rt.realisticDomRender_10k.classic.medianMs.toFixed(2)} / ${rt.realisticDomRender_10k.classic.p95Ms.toFixed(2)} | ${rt.realisticDomRender_10k.esm.medianMs.toFixed(2)} / ${rt.realisticDomRender_10k.esm.p95Ms.toFixed(2)} |`,
    '',
    '| ESM Graph | Native ms | Sandbox ms | Ratio | Probes | Compiles | Rebuilds | Blobs |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    `| \`100\` clean (${clean100.totalModules} mods) | ${clean100.native.medianMs.toFixed(2)} | ${clean100.sandbox.medianMs.toFixed(2)} | ${clean100.ratio.toFixed(2)}x | ${clean100.probeImportCount} | ${clean100.compileCount} | ${clean100.rebuildCount} | ${clean100.totalBlobsCreated} |`,
    `| \`100_collide\` (${collide100.totalModules} mods) | ${collide100.native.medianMs.toFixed(2)} | ${collide100.sandbox.medianMs.toFixed(2)} | ${collide100.ratio.toFixed(2)}x | ${collide100.probeImportCount} | ${collide100.compileCount} | ${collide100.rebuildCount} | ${collide100.totalBlobsCreated} |`,
  );

  if (evaluation.failures.length > 0) {
    lines.push('', '## Failures', '', ...evaluation.failures.map((failure) => `- ${failure}`));
  }

  lines.push('');
  return lines.join('\n');
}
