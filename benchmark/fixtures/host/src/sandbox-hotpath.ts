import { createSandbox } from '../../../../packages/sandbox/dist/esm/index.js';
import {
  EsmSandboxEngine,
  prepareEsmLexer,
  rewriteModule,
  transpileStyleRule,
  transpileStyleText,
} from '../../../../packages/shared/dist/esm/index.js';
import { namespaceAnimations } from '../../../../packages/shared/dist/esm/assets-transpilers/css.js';

export interface TimingSummary {
  medianMs: number;
  p95Ms: number;
  samplesMs: number[];
}

export interface RuntimeBenchmarkPair {
  native: TimingSummary;
  classic: TimingSummary;
  esm: TimingSummary;
}

export interface RuntimeSuiteOptions {
  warmup: number;
  runs: number;
}

export interface RuntimeSuiteResult {
  invariants: {
    docCreateElementIdentityClassic: boolean;
    docCreateElementIdentityEsm: boolean;
    docQuerySelectorIdentityClassic: boolean;
    docQuerySelectorIdentityEsm: boolean;
    windowAtobLengthZeroClassic: boolean;
    windowAtobLengthZeroEsm: boolean;
    windowSetTimeoutLengthZeroClassic: boolean;
    windowSetTimeoutLengthZeroEsm: boolean;
  };
  benchmarks: {
    windowAppRead_500k: RuntimeBenchmarkPair;
    windowAppWrite_500k: RuntimeBenchmarkPair;
    windowNativeProp_50k: RuntimeBenchmarkPair;
    windowAtobCall_50k: RuntimeBenchmarkPair;
    docCreate_20k: RuntimeBenchmarkPair;
    realisticDomRender_10k: RuntimeBenchmarkPair;
  };
}

export interface StyleSuiteOptions {
  baseUrl: string;
  warmup: number;
  runs: number;
  importDelayMs: number;
  importCount: number;
  importRuns: number;
}

export interface StyleSuiteResult {
  invariants: {
    tailwindIconfontFastPathIdentity: boolean;
    scopedRuleFastPathIdentity: boolean;
    animRewriteVerified: boolean;
    cssomNoDoubleScope: boolean;
    importPrefetchOrderPreserved: boolean;
  };
  sizes: {
    tailwindIconfontBytes: number;
    animCssBytes: number;
  };
  benchmarks: {
    tailwindIconfontTranspile: TimingSummary;
    tailwindIconfontNamespaceOnly: TimingSummary;
    anim300kbNamespace: TimingSummary;
    anim300kbFullTokenizeControl: TimingSummary;
    cssom1000Native: TimingSummary;
    cssom1000Remount: TimingSummary;
    cssom1000Anim: TimingSummary;
    importPrefetch: TimingSummary & { serialBaselineMs: number };
  };
}

export interface EsmGraphMetrics {
  totalModules: number;
  native: TimingSummary;
  sandbox: TimingSummary;
  ratio: number;
  allRunsMatchExports: boolean;
  probeImportCount: number;
  maxProbeImportCount: number;
  compileCount: number;
  maxCompileCount: number;
  rebuildCount: number;
  minRebuildCount: number;
  totalBlobsCreated: number;
  maxBlobsCreated: number;
  allBlobCountsMatchFormula: boolean;
  stages: {
    collectGraphMs: number;
    compileCpuMs: number;
    probeModulesMs: number;
    flushImportMapMs: number;
    executeModuleMs: number;
  };
}

export interface EsmSuiteOptions {
  baseUrl: string;
  esmRuns: number;
  sourcemapWarmup: number;
  sourcemapRuns: number;
}

export interface EsmSuiteResult {
  invariants: {
    sourcemapNoBase64GlobalLeakage: boolean;
    sourcemapShiftedCommentValid: boolean;
  };
  graphs: {
    clean100: EsmGraphMetrics;
    collide100: EsmGraphMetrics;
  };
  sourcemap300: {
    moduleCount: number;
    avgMapPayloadBytes: number;
    plain: TimingSummary;
    withMap: TimingSummary;
    legacyRemapControl: TimingSummary;
    deltaMs: number;
    vsLegacyRatio: number;
  };
}

interface WorkloadApi {
  windowAppRead_500k(): number;
  windowAppWrite_500k(): number;
  windowNativeProp_50k(): number;
  windowAtobCall_50k(): number;
  docCreate_20k(): number;
  realisticDomRender_10k(): number;
}

type WorkloadKey = keyof WorkloadApi;

interface InstrumentedEsmEngineProto {
  collectGraph: (this: unknown, ...args: unknown[]) => Promise<unknown>;
  compileModuleSource: (this: unknown, ...args: unknown[]) => unknown;
  rebuildModule: (this: unknown, ...args: unknown[]) => unknown;
  probeModules: (this: unknown, ...args: unknown[]) => Promise<unknown>;
  flushImportMapEntries: (this: unknown, ...args: unknown[]) => unknown;
  executeModule: (this: unknown, ...args: unknown[]) => Promise<unknown>;
}

const SCOPE_ROOT = '[data-qiankun="hotpath-app"]';

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function summarize(samples: number[]): TimingSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const p95Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  return {
    medianMs: round2(median),
    p95Ms: round2(sorted[p95Index]),
    samplesMs: samples.map(round2),
  };
}

function measureInterleaved<K extends string>(
  fns: Record<K, () => number>,
  warmup: number,
  runs: number,
): Record<K, TimingSummary> {
  const keys = Object.keys(fns) as K[];
  let sink = 0;

  for (let w = 0; w < warmup; w += 1) {
    for (const key of keys) {
      sink ^= fns[key]();
    }
  }

  const samples = Object.fromEntries(keys.map((key) => [key, [] as number[]])) as Record<K, number[]>;
  for (let r = 0; r < runs; r += 1) {
    // Rotate arm order each round to avoid positional CPU ramp or GC bias.
    for (let offset = 0; offset < keys.length; offset += 1) {
      const key = keys[(r + offset) % keys.length];
      const t0 = performance.now();
      sink ^= fns[key]();
      samples[key].push(performance.now() - t0);
    }
  }

  // Keep sink observable to prevent dead-code elimination.
  if (sink === Number.MIN_SAFE_INTEGER) {
    console.debug(sink);
  }

  return Object.fromEntries(keys.map((key) => [key, summarize(samples[key])])) as Record<K, TimingSummary>;
}

function buildWorkloadScript(): string {
  return `
    window.__APP_VAL__ = 42;
    window.appVal = 42;
    const rootEl = document.createElement('div');
    document.body.appendChild(rootEl);

    window.__HOTPATH_W__ = {
      windowAppRead_500k() {
        let sum = 0;
        for (let i = 0; i < 500000; i++) {
          sum += window.__APP_VAL__;
        }
        return sum;
      },
      windowAppWrite_500k() {
        for (let i = 0; i < 500000; i++) {
          window.appVal = i;
        }
        return window.appVal;
      },
      windowNativeProp_50k() {
        let sum = 0;
        for (let i = 0; i < 50000; i++) {
          const a = window.setTimeout;
          const b = window.HTMLElement;
          if (a && b) sum += 1;
        }
        return sum;
      },
      windowAtobCall_50k() {
        let sum = 0;
        for (let i = 0; i < 50000; i++) {
          sum += window.atob('YWJj').length;
        }
        return sum;
      },
      docCreate_20k() {
        let count = 0;
        for (let i = 0; i < 20000; i++) {
          const d = document.createElement('div');
          const t = document.createTextNode('hi');
          d.appendChild(t);
          count += d.childNodes.length;
        }
        return count;
      },
      realisticDomRender_10k() {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < 10000; i++) {
          const row = document.createElement('div');
          row.className = 'row';
          row.setAttribute('data-idx', String(i));
          const span = document.createElement('span');
          const txt = document.createTextNode('Item ' + i);
          span.appendChild(txt);
          row.appendChild(span);
          frag.appendChild(row);
        }
        rootEl.replaceChildren(frag);
        return rootEl.childNodes.length;
      },
    };
  `;
}

async function runRuntimeSuite({ warmup, runs }: RuntimeSuiteOptions): Promise<RuntimeSuiteResult> {
  const classicContainer = document.createElement('div');
  document.body.appendChild(classicContainer);
  const classicSandbox = createSandbox('hotpath-rt-classic', { container: classicContainer });
  await classicSandbox.mount(classicContainer);

  const esmContainer = document.createElement('div');
  document.body.appendChild(esmContainer);
  const esmSandbox = createSandbox('hotpath-rt-esm', { container: esmContainer });
  await esmSandbox.mount(esmContainer);

  try {
    const classicWin = classicSandbox.instance.globalThis as unknown as Record<string, unknown>;
    const esmWin = esmSandbox.instance.globalThis as unknown as Record<string, unknown>;
    const classicDoc = classicWin.document as Document;
    const esmDoc = esmWin.document as Document;

    const invariants = {
      docCreateElementIdentityClassic: classicDoc.createElement === classicDoc.createElement,
      docCreateElementIdentityEsm: esmDoc.createElement === esmDoc.createElement,
      docQuerySelectorIdentityClassic: classicDoc.querySelector === classicDoc.querySelector,
      docQuerySelectorIdentityEsm: esmDoc.querySelector === esmDoc.querySelector,
      windowAtobLengthZeroClassic: (classicWin.atob as (...args: unknown[]) => unknown).length === 0,
      windowAtobLengthZeroEsm: (esmWin.atob as (...args: unknown[]) => unknown).length === 0,
      windowSetTimeoutLengthZeroClassic: (classicWin.setTimeout as (...args: unknown[]) => unknown).length === 0,
      windowSetTimeoutLengthZeroEsm: (esmWin.setTimeout as (...args: unknown[]) => unknown).length === 0,
    };

    const workloadBody = buildWorkloadScript();
    const nativeScript = document.createElement('script');
    nativeScript.textContent = `(() => { ${workloadBody} })();`;
    document.head.appendChild(nativeScript);
    nativeScript.remove();

    const nativeW = (window as unknown as { __HOTPATH_W__: WorkloadApi }).__HOTPATH_W__;

    await classicSandbox.instance.evaluateScript(workloadBody, { sourceURL: 'http://localhost/hotpath-classic.js' });
    const classicW = classicWin.__HOTPATH_W__ as WorkloadApi;

    const esmNs = await esmSandbox.instance.evaluateModuleScript({
      code: `${workloadBody}\nexport const W = window.__HOTPATH_W__;`,
      baseUrl: location.href,
    });
    const esmW = esmNs.W as WorkloadApi;

    const workloadKeys: WorkloadKey[] = [
      'windowAppRead_500k',
      'windowAppWrite_500k',
      'windowNativeProp_50k',
      'windowAtobCall_50k',
      'docCreate_20k',
      'realisticDomRender_10k',
    ];

    const benchmarks = {} as RuntimeSuiteResult['benchmarks'];
    for (const key of workloadKeys) {
      benchmarks[key] = measureInterleaved(
        {
          native: () => nativeW[key](),
          classic: () => classicW[key](),
          esm: () => esmW[key](),
        },
        warmup,
        runs,
      );
    }

    return { invariants, benchmarks };
  } finally {
    await classicSandbox.dispose();
    await esmSandbox.dispose();
    classicContainer.remove();
    esmContainer.remove();
    const winRecord = window as unknown as Record<string, unknown>;
    delete winRecord.__HOTPATH_W__;
    delete winRecord.__APP_VAL__;
    delete winRecord.appVal;
  }
}

function buildTailwindIconfontNoAnimCss(targetBytes: number): string {
  const parts: string[] = [];
  let bytes = 0;
  let i = 0;
  while (bytes < targetBytes) {
    const chunk = `.hover\\:bg-blue-500.w-1\\/2.p-\\[10px\\].text-\\[\\#1a2b3c\\].c-${i} {
  display: flex;
  padding: 8px 12px;
  color: #1f2937;
  background-color: rgba(255, 255, 255, 0.9);
  border: 1px solid #e5e7eb;
}
.icon-glyph-${i}::before {
  content: "\\e600\\f001\\a0";
  font-family: "iconfont";
}
`;
    parts.push(chunk);
    bytes += chunk.length;
    i += 1;
  }
  return parts.join('');
}

function buildAnim300kbCss(targetBytes: number): string {
  const parts: string[] = [];
  let bytes = 0;
  let i = 0;
  while (bytes < targetBytes) {
    let chunk: string;
    if (i % 20 === 0) {
      chunk = `@keyframes spin_${i} {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.hover\\:scale-105.anim-${i} {
  display: inline-flex;
  animation: spin_${i} 1.2s ease-in-out infinite;
  color: #111827;
}
`;
    } else {
      chunk = `.hover\\:bg-slate-100.w-1\\/2.p-\\[8px\\].row-${i} {
  display: flex;
  padding: 6px 10px;
  color: #374151;
  border-bottom: 1px solid #f3f4f6;
}
`;
    }
    parts.push(chunk);
    bytes += chunk.length;
    i += 1;
  }
  return parts.join('');
}

/**
 * Reference pre-optimization full-sheet CSS tokenizer + token-grouping pass.
 * Used strictly as a same-process CPU-scaling control for `anim300kbNamespace`.
 */
function legacyFullTokenizeCss(css: string): number {
  interface LegacyToken {
    kind: 'ident' | 'string' | 'function' | 'number' | 'trivia' | 'delimiter';
    text: string;
    value: string;
  }
  const tokens: LegacyToken[] = [];
  let index = 0;
  const len = css.length;
  while (index < len) {
    const start = index;
    const ch = css[index];
    let kind: LegacyToken['kind'] = 'delimiter';
    if (/\s/.test(ch)) {
      while (index < len && /\s/.test(css[index])) index += 1;
      kind = 'trivia';
    } else if (css.startsWith('/*', index)) {
      const end = css.indexOf('*/', index + 2);
      index = end === -1 ? len : end + 2;
      kind = 'trivia';
    } else if (ch === '"' || ch === "'") {
      index += 1;
      while (index < len && css[index] !== ch) {
        if (css[index] === '\\') index += 2;
        else index += 1;
      }
      if (index < len) index += 1;
      kind = 'string';
    } else if (/^[+-]?(?:\d*\.\d+|\d+)/.test(css.slice(index, index + 24))) {
      const m = /^[+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?(?:%|[\w-]+)?/.exec(css.slice(index, index + 48));
      index += m ? m[0].length : 1;
      kind = 'number';
    } else if (/[a-zA-Z_\\-]/.test(ch) || ch.charCodeAt(0) >= 0x80) {
      while (index < len && (/[a-zA-Z0-9_\\-]/.test(css[index]) || css.charCodeAt(index) >= 0x80)) {
        if (css[index] === '\\') index += 2;
        else index += 1;
      }
      kind = 'ident';
    } else {
      index += 1;
    }
    const text = css.slice(start, index);
    tokens.push({ kind, text, value: kind === 'string' ? text.slice(1, -1) : text });
  }

  const grouped: LegacyToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const isFunction = token.kind === 'ident' && tokens[i + 1]?.text === '(';
    const opening = isFunction ? '(' : token.text;
    if (opening !== '(' && opening !== '[') {
      grouped.push(token);
      continue;
    }
    const closing = opening === '(' ? ')' : ']';
    let depth = 1;
    let end = i + (isFunction ? 2 : 1);
    for (; end < tokens.length && depth > 0; end += 1) {
      const cur = tokens[end];
      if (cur.kind !== 'delimiter') continue;
      if (cur.text === opening) depth += 1;
      if (cur.text === closing) depth -= 1;
    }
    grouped.push({
      kind: 'function',
      text: tokens
        .slice(i, end)
        .map((t) => t.text)
        .join(''),
      value: opening,
    });
    i = end - 1;
  }
  return grouped.length;
}

async function runStyleSuite(opts: StyleSuiteOptions): Promise<StyleSuiteResult> {
  const tailwindIconfontNoAnimCss = buildTailwindIconfontNoAnimCss(300 * 1024);
  const anim300kbCss = buildAnim300kbCss(300 * 1024);
  const boundFetch = window.fetch.bind(window);
  const styleOpts = { appName: 'app', scopeRoot: SCOPE_ROOT, fetch: boundFetch };

  // Structural invariants
  const fastPathOutput = namespaceAnimations(tailwindIconfontNoAnimCss, 'app');
  const tailwindIconfontFastPathIdentity = fastPathOutput === tailwindIconfontNoAnimCss;

  const alreadyScopedTailwindRule = `@scope (${SCOPE_ROOT}) { .hover\\:bg-blue-500 { content: "\\e600"; } }`;
  const scopedRuleFastPathIdentity =
    transpileStyleRule(alreadyScopedTailwindRule, { appName: 'app', scopeRoot: SCOPE_ROOT }) ===
    alreadyScopedTailwindRule;

  const animOut = namespaceAnimations(anim300kbCss, 'app');
  const animRewriteVerified =
    animOut.includes('@keyframes __qk_app_spin_0') && animOut.includes('animation: __qk_app_spin_0');

  const cssTiming = measureInterleaved(
    {
      tailwindIconfontTranspile: () => {
        const res = transpileStyleText(tailwindIconfontNoAnimCss, styleOpts);
        return typeof res === 'string' ? res.length : 0;
      },
      tailwindIconfontNamespaceOnly: () => namespaceAnimations(tailwindIconfontNoAnimCss, 'app').length,
      anim300kbNamespace: () => namespaceAnimations(anim300kbCss, 'app').length,
      anim300kbFullTokenizeControl: () => legacyFullTokenizeCss(anim300kbCss),
    },
    opts.warmup,
    opts.runs,
  );

  // CSSOM 1,000 rules × 10 fresh sheets per sample (keeps native denominator >= 4ms to avoid 0.1ms timer quantization noise)
  const cssomBatchRepeats = 10;
  const nativeRules = Array.from(
    { length: 1000 },
    (_, i) => `.c-${i} { color: rgb(${i % 255}, 40, 80); padding: ${i % 16}px; }`,
  );
  const remountScopedRules = nativeRules.map((rule) => `@scope (${SCOPE_ROOT}) { ${rule} }`);
  const animRules = Array.from(
    { length: 1000 },
    (_, i) => `.a-${i} { animation: fade_${i % 20} 200ms ease-in; color: #333; }`,
  );

  const sampleRemountRule = transpileStyleRule(remountScopedRules[0], { appName: 'app', scopeRoot: SCOPE_ROOT });
  const sampleAnimRule = transpileStyleRule(animRules[0], { appName: 'app', scopeRoot: SCOPE_ROOT });
  const cssomNoDoubleScope =
    sampleRemountRule === remountScopedRules[0] &&
    !sampleRemountRule.includes('@scope (@scope') &&
    sampleAnimRule.includes('__qk_app_fade_0');

  const cssomTimingRaw = measureInterleaved(
    {
      native: () => {
        let count = 0;
        for (let b = 0; b < cssomBatchRepeats; b += 1) {
          const sheet = new CSSStyleSheet();
          for (let i = 0; i < nativeRules.length; i += 1) {
            sheet.insertRule(nativeRules[i], sheet.cssRules.length);
          }
          count += sheet.cssRules.length;
        }
        return count;
      },
      remount: () => {
        let count = 0;
        for (let b = 0; b < cssomBatchRepeats; b += 1) {
          const sheet = new CSSStyleSheet();
          for (let i = 0; i < remountScopedRules.length; i += 1) {
            const transpiled = transpileStyleRule(remountScopedRules[i], { appName: 'app', scopeRoot: SCOPE_ROOT });
            sheet.insertRule(transpiled, sheet.cssRules.length);
          }
          count += sheet.cssRules.length;
        }
        return count;
      },
      anim: () => {
        let count = 0;
        for (let b = 0; b < cssomBatchRepeats; b += 1) {
          const sheet = new CSSStyleSheet();
          for (let i = 0; i < animRules.length; i += 1) {
            const transpiled = transpileStyleRule(animRules[i], { appName: 'app', scopeRoot: SCOPE_ROOT });
            sheet.insertRule(transpiled, sheet.cssRules.length);
          }
          count += sheet.cssRules.length;
        }
        return count;
      },
    },
    opts.warmup,
    opts.runs,
  );

  // Normalize CSSOM timings back to per-1,000-rules ms so numbers match single-1k scale.
  const normalizePerBatch = (summary: TimingSummary): TimingSummary =>
    summarize(summary.samplesMs.map((ms) => ms / cssomBatchRepeats));

  // Sibling @import concurrent prefetch (e.g. 6 × 30ms = 180ms serial baseline)
  let importPrefetchOrderPreserved = true;
  const runImportPrefetchOnce = async (runTag: string): Promise<number> => {
    const css = Array.from(
      { length: opts.importCount },
      (_, idx) => `@import url("${opts.baseUrl}/css-import/part-${idx}.css?delay=${opts.importDelayMs}&r=${runTag}");`,
    ).join('\n');
    const t0 = performance.now();
    const out = await transpileStyleText(css, {
      appName: 'app',
      scopeRoot: SCOPE_ROOT,
      baseURL: `${opts.baseUrl}/css-import/entry.css`,
      fetch: boundFetch,
    });
    const elapsed = performance.now() - t0;
    let prevIdx = -1;
    for (let idx = 0; idx < opts.importCount; idx += 1) {
      const markerPos = out.indexOf(`--import-order: ${idx};`);
      if (markerPos <= prevIdx) {
        importPrefetchOrderPreserved = false;
      }
      prevIdx = markerPos;
    }
    return elapsed;
  };

  // Warmup once
  await runImportPrefetchOnce('warmup');
  const importSamples: number[] = [];
  for (let r = 0; r < opts.importRuns; r += 1) {
    importSamples.push(await runImportPrefetchOnce(`run-${r}`));
  }

  return {
    invariants: {
      tailwindIconfontFastPathIdentity,
      scopedRuleFastPathIdentity,
      animRewriteVerified,
      cssomNoDoubleScope,
      importPrefetchOrderPreserved,
    },
    sizes: {
      tailwindIconfontBytes: tailwindIconfontNoAnimCss.length,
      animCssBytes: anim300kbCss.length,
    },
    benchmarks: {
      tailwindIconfontTranspile: cssTiming.tailwindIconfontTranspile,
      tailwindIconfontNamespaceOnly: cssTiming.tailwindIconfontNamespaceOnly,
      anim300kbNamespace: cssTiming.anim300kbNamespace,
      anim300kbFullTokenizeControl: cssTiming.anim300kbFullTokenizeControl,
      cssom1000Native: normalizePerBatch(cssomTimingRaw.native),
      cssom1000Remount: normalizePerBatch(cssomTimingRaw.remount),
      cssom1000Anim: normalizePerBatch(cssomTimingRaw.anim),
      importPrefetch: {
        ...summarize(importSamples),
        serialBaselineMs: opts.importCount * opts.importDelayMs,
      },
    },
  };
}

interface SourceMapFixture {
  url: string;
  plain: string;
  withMap: string;
  base64Payload: string;
}

function buildSourceMapFixtures(count: number): SourceMapFixture[] {
  const encoder = new TextEncoder();
  const encodeB64 = (text: string): string => {
    const bytes = encoder.encode(text);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as unknown as number[]);
    }
    return btoa(binary);
  };

  const fixtures: SourceMapFixture[] = [];
  for (let i = 0; i < count; i += 1) {
    const lines = [
      `import { helper as h_${i} } from './dep_${i % 20}.js';`,
      `export function moduleFn_${i}(x) {`,
      `  const base = window.location.pathname.length + document.title.length;`,
      `  let acc = base + h_${i}(x);`,
    ];
    for (let k = 0; k < 24; k += 1) {
      lines.push(`  acc = (acc + Math.imul(x + ${k}, 31)) | 0;`);
    }
    lines.push(`  return acc;`, `}`);
    const plain = lines.join('\n');

    // Create a ~9KB Base64 inline source map containing tokens like window/open/top/URL/Map
    // in its source content to verify scan-range trimming prevents global leakage.
    const fillerSource = Array.from(
      { length: 40 },
      (_, k) => `// window open top URL Map document location performance line ${i}_${k} ${'x'.repeat(80)}`,
    ).join('\n');
    const rawMap = {
      version: 3,
      sources: [`src/mod_${i}.ts`],
      sourcesContent: [`${plain}\n${fillerSource}`],
      names: ['moduleFn', 'base', 'acc', 'helper'],
      mappings: 'AAAA,SAAS,CAAC,GAAG,CAAC;'.repeat(80),
    };
    const base64Payload = encodeB64(JSON.stringify(rawMap));
    const withMap = `${plain}\n//# sourceMappingURL=data:application/json;base64,${base64Payload}`;
    fixtures.push({
      url: `http://127.0.0.1/src/mod_${i}.js`,
      plain,
      withMap,
      base64Payload,
    });
  }
  return fixtures;
}

/**
 * Reference pre-optimization inline Base64 SourceMap decoder/encoder
 * (`Uint8Array.from` per-char callback + per-call `TextDecoder`/`TextEncoder` + `Array.from` copy).
 * Used strictly as a CPU-scaling reference control in the same Chromium process.
 */
function legacyRemapInlineSourceMapControl(base64Payload: string, moduleUrl: string, injectedLines: number): number {
  const binary = atob(base64Payload);
  const decodedBytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const json = new TextDecoder().decode(decodedBytes);
  const map = JSON.parse(json) as { sources?: Array<string | null>; mappings?: string; sourceRoot?: string };
  if (map.sources) {
    map.sources = map.sources.map((src) => (src ? new URL(src, moduleUrl).href : src));
    delete map.sourceRoot;
  }
  map.mappings = ';'.repeat(injectedLines) + (map.mappings ?? '');
  const encodedBytes = new TextEncoder().encode(JSON.stringify(map));
  let outBinary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < encodedBytes.length; i += chunkSize) {
    outBinary += String.fromCharCode(...Array.from(encodedBytes.subarray(i, i + chunkSize)));
  }
  return btoa(outBinary).length;
}

async function runEsmSuite(opts: EsmSuiteOptions): Promise<EsmSuiteResult> {
  await prepareEsmLexer();

  // Warm up one-time ESM capability probe before timing.
  const warmContainer = document.createElement('div');
  document.body.appendChild(warmContainer);
  const warmSandbox = createSandbox('hotpath-esm-warm', { container: warmContainer });
  await warmSandbox.mount(warmContainer);
  await warmSandbox.instance.evaluateModuleScript({ code: 'export const ok = 1;', baseUrl: location.href });
  await warmSandbox.dispose();
  warmContainer.remove();

  // Instrument EsmSandboxEngine prototype to observe exact stage counts & timings.
  const proto = EsmSandboxEngine.prototype as unknown as InstrumentedEsmEngineProto;
  const origCollect = proto.collectGraph;
  const origCompile = proto.compileModuleSource;
  const origRebuild = proto.rebuildModule;
  const origProbe = proto.probeModules;
  const origFlush = proto.flushImportMapEntries;
  const origExec = proto.executeModule;

  let probeModulesDepth = 0;
  let metrics = {
    collectGraphMs: 0,
    compileCount: 0,
    compileCpuMs: 0,
    rebuildCount: 0,
    probeModulesMs: 0,
    probeImportCount: 0,
    flushImportMapMs: 0,
    executeModuleMs: 0,
    blobCreateCount: 0,
  };

  const resetMetrics = (): void => {
    probeModulesDepth = 0;
    metrics = {
      collectGraphMs: 0,
      compileCount: 0,
      compileCpuMs: 0,
      rebuildCount: 0,
      probeModulesMs: 0,
      probeImportCount: 0,
      flushImportMapMs: 0,
      executeModuleMs: 0,
      blobCreateCount: 0,
    };
  };

  proto.collectGraph = async function (...args: unknown[]) {
    const t0 = performance.now();
    const res = await origCollect.apply(this, args);
    if (args.length === 1) metrics.collectGraphMs += performance.now() - t0;
    return res;
  };
  proto.compileModuleSource = function (...args: unknown[]) {
    metrics.compileCount += 1;
    return origCompile.apply(this, args);
  };
  proto.rebuildModule = function (...args: unknown[]) {
    metrics.rebuildCount += 1;
    return origRebuild.apply(this, args);
  };
  proto.probeModules = async function (...args: unknown[]) {
    const t0 = performance.now();
    probeModulesDepth += 1;
    try {
      return await origProbe.apply(this, args);
    } finally {
      probeModulesDepth -= 1;
      metrics.probeModulesMs += performance.now() - t0;
    }
  };
  proto.flushImportMapEntries = function (...args: unknown[]) {
    const t0 = performance.now();
    const res = origFlush.apply(this, args);
    metrics.flushImportMapMs += performance.now() - t0;
    return res;
  };
  proto.executeModule = async function (...args: unknown[]) {
    const t0 = performance.now();
    const res = await origExec.apply(this, args);
    metrics.executeModuleMs += performance.now() - t0;
    return res;
  };

  const runGraphBench = async (graphName: '100' | '100_collide', totalModules: number): Promise<EsmGraphMetrics> => {
    const nativeSamples: number[] = [];
    const sandboxSamples: number[] = [];
    let allRunsMatchExports = true;
    let maxProbeImportCount = 0;
    let maxCompileCount = 0;
    let minRebuildCount = Number.POSITIVE_INFINITY;
    let maxBlobsCreated = 0;
    let allBlobCountsMatchFormula = true;
    let lastMetrics = { ...metrics };

    // 1 warmup + esmRuns measured rounds; each round uses unique URL namespace so neither
    // native browser module cache nor sandbox cache carries over between runs.
    const totalRounds = opts.esmRuns + 1;
    for (let r = 0; r < totalRounds; r += 1) {
      const isWarmup = r === 0;
      const runTag = isWarmup ? 'w0' : `r${r}`;
      const nativeEntryUrl = `${opts.baseUrl}/esm/${graphName}/${runTag}-native/entry.js`;
      const sandboxEntryUrl = `${opts.baseUrl}/esm/${graphName}/${runTag}-sandbox/entry.js`;

      const runNative = async (): Promise<{ ms: number; total: number }> => {
        const t0 = performance.now();
        const ns = (await import(/* @vite-ignore */ nativeEntryUrl)) as { total: number };
        return { ms: performance.now() - t0, total: ns.total };
      };

      const runSandbox = async (): Promise<{ ms: number; total: number }> => {
        resetMetrics();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const sb = createSandbox(`hotpath-esm-${graphName}-${runTag}`, {
          container,
          compartmentOptions: {
            moduleHost: {
              entryUrl: sandboxEntryUrl,
              createModuleUrl: (code: string) => {
                metrics.blobCreateCount += 1;
                return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
              },
              moduleImporter: (url: string) => {
                if (probeModulesDepth > 0) {
                  metrics.probeImportCount += 1;
                }
                return import(/* @vite-ignore */ url);
              },
            },
          },
        });
        await sb.mount(container);
        const t0 = performance.now();
        const ns = (await sb.instance.import(sandboxEntryUrl)) as { total: number };
        const ms = performance.now() - t0;
        await sb.dispose();
        container.remove();
        return { ms, total: ns.total };
      };

      // Alternate order across measured rounds to cancel ordering bias.
      let nativeRes: { ms: number; total: number };
      let sandboxRes: { ms: number; total: number };
      if (r % 2 === 0) {
        nativeRes = await runNative();
        sandboxRes = await runSandbox();
      } else {
        sandboxRes = await runSandbox();
        nativeRes = await runNative();
      }

      if (nativeRes.total !== sandboxRes.total || !(sandboxRes.total > 0)) {
        allRunsMatchExports = false;
      }

      if (!isWarmup) {
        nativeSamples.push(nativeRes.ms);
        sandboxSamples.push(sandboxRes.ms);
        maxProbeImportCount = Math.max(maxProbeImportCount, metrics.probeImportCount);
        maxCompileCount = Math.max(maxCompileCount, metrics.compileCount);
        minRebuildCount = Math.min(minRebuildCount, metrics.rebuildCount);
        maxBlobsCreated = Math.max(maxBlobsCreated, metrics.blobCreateCount);
        const expectedBlobs = totalModules + 1 + metrics.probeImportCount;
        if (metrics.blobCreateCount !== expectedBlobs) {
          allBlobCountsMatchFormula = false;
        }
        lastMetrics = { ...metrics };
      }
    }

    const nativeSummary = summarize(nativeSamples);
    const sandboxSummary = summarize(sandboxSamples);
    return {
      totalModules,
      native: nativeSummary,
      sandbox: sandboxSummary,
      ratio: round2(sandboxSummary.medianMs / Math.max(nativeSummary.medianMs, 0.1)),
      allRunsMatchExports,
      probeImportCount: lastMetrics.probeImportCount,
      maxProbeImportCount,
      compileCount: lastMetrics.compileCount,
      maxCompileCount,
      rebuildCount: lastMetrics.rebuildCount,
      minRebuildCount: Number.isFinite(minRebuildCount) ? minRebuildCount : 0,
      totalBlobsCreated: lastMetrics.blobCreateCount,
      maxBlobsCreated,
      allBlobCountsMatchFormula,
      stages: {
        collectGraphMs: round2(lastMetrics.collectGraphMs),
        compileCpuMs: round2(lastMetrics.compileCpuMs),
        probeModulesMs: round2(lastMetrics.probeModulesMs),
        flushImportMapMs: round2(lastMetrics.flushImportMapMs),
        executeModuleMs: round2(lastMetrics.executeModuleMs),
      },
    };
  };

  try {
    // 100 leaf + 10 group + 1 entry = 111 modules
    const clean100 = await runGraphBench('100', 111);
    const collide100 = await runGraphBench('100_collide', 111);

    // 300 Vite Dev inline Base64 SourceMap benchmark
    const globalsBaseSet = new Set([
      'window',
      'document',
      'location',
      'open',
      'top',
      'URL',
      'Map',
      'performance',
      'console',
    ]);
    const resolveSpecifier = (specifier: string, baseUrl: string): string => new URL(specifier, baseUrl).href;
    const fixtures = buildSourceMapFixtures(300);

    const firstPlain = rewriteModule({
      source: fixtures[0].plain,
      url: fixtures[0].url,
      instanceKey: '__qk_sm_check__',
      globalsBaseSet,
      resolveSpecifier,
    });
    const firstWithMap = rewriteModule({
      source: fixtures[0].withMap,
      url: fixtures[0].url,
      instanceKey: '__qk_sm_check__',
      globalsBaseSet,
      resolveSpecifier,
    });

    const sourcemapNoBase64GlobalLeakage =
      JSON.stringify(firstPlain.destructured) === JSON.stringify(firstWithMap.destructured);
    const sourcemapShiftedCommentValid = firstWithMap.code.includes(
      '//# sourceMappingURL=data:application/json;base64,',
    );

    const smTiming = measureInterleaved(
      {
        plain: () => {
          let sum = 0;
          for (let i = 0; i < fixtures.length; i += 1) {
            const f = fixtures[i];
            sum += rewriteModule({
              source: f.plain,
              url: f.url,
              instanceKey: '__qk_sm_bench__',
              globalsBaseSet,
              resolveSpecifier,
            }).code.length;
          }
          return sum;
        },
        withMap: () => {
          let sum = 0;
          for (let i = 0; i < fixtures.length; i += 1) {
            const f = fixtures[i];
            sum += rewriteModule({
              source: f.withMap,
              url: f.url,
              instanceKey: '__qk_sm_bench__',
              globalsBaseSet,
              resolveSpecifier,
            }).code.length;
          }
          return sum;
        },
        legacyRemapControl: () => {
          let sum = 0;
          for (let i = 0; i < fixtures.length; i += 1) {
            const f = fixtures[i];
            sum += legacyRemapInlineSourceMapControl(f.base64Payload, f.url, 3);
          }
          return sum;
        },
      },
      opts.sourcemapWarmup,
      opts.sourcemapRuns,
    );

    const deltaMs = round2(Math.max(0, smTiming.withMap.medianMs - smTiming.plain.medianMs));
    const vsLegacyRatio = round2(deltaMs / Math.max(smTiming.legacyRemapControl.medianMs, 0.1));
    const avgMapPayloadBytes = Math.round(
      fixtures.reduce((acc, f) => acc + f.base64Payload.length, 0) / fixtures.length,
    );

    return {
      invariants: {
        sourcemapNoBase64GlobalLeakage,
        sourcemapShiftedCommentValid,
      },
      graphs: {
        clean100,
        collide100,
      },
      sourcemap300: {
        moduleCount: fixtures.length,
        avgMapPayloadBytes,
        plain: smTiming.plain,
        withMap: smTiming.withMap,
        legacyRemapControl: smTiming.legacyRemapControl,
        deltaMs,
        vsLegacyRatio,
      },
    };
  } finally {
    proto.collectGraph = origCollect;
    proto.compileModuleSource = origCompile;
    proto.rebuildModule = origRebuild;
    proto.probeModules = origProbe;
    proto.flushImportMapEntries = origFlush;
    proto.executeModule = origExec;
  }
}

window.__SANDBOX_HOTPATH__ = {
  runRuntimeSuite,
  runStyleSuite,
  runEsmSuite,
};

declare global {
  interface Window {
    __SANDBOX_HOTPATH__: {
      runRuntimeSuite(opts: RuntimeSuiteOptions): Promise<RuntimeSuiteResult>;
      runStyleSuite(opts: StyleSuiteOptions): Promise<StyleSuiteResult>;
      runEsmSuite(opts: EsmSuiteOptions): Promise<EsmSuiteResult>;
    };
  }
}
