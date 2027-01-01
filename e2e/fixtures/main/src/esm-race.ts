import { EsmSandboxEngine } from '@qiankunjs/shared';
import { SUB_APP_ENTRIES } from '../../../ports';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForProbe(probe: Promise<void>, imports: Promise<unknown>[]): Promise<void> {
  let probeReached = false;
  // Capability checks or module loading can fail before the importer reaches the barrier.
  // Observe every active import so an unreachable probe cannot leave the fixture pending.
  await Promise.race([
    probe.then(() => {
      probeReached = true;
    }),
    ...imports.map(async (pendingImport) => {
      await pendingImport;
      if (!probeReached) {
        throw new Error('Module import completed before reaching the expected probe');
      }
    }),
  ]);
}

const nativeImport = (moduleUrl: string): Promise<Record<string, unknown>> =>
  import(/* @vite-ignore */ moduleUrl) as Promise<Record<string, unknown>>;

// Not every engine parses `using` declarations yet (WebKit 26.5 throws a SyntaxError),
// so edge cases exercising that syntax are gated on runtime support.
function supportsUsingDeclarations(): boolean {
  try {
    new Function('using resource = { [Symbol.dispose]() {} };');
    return true;
  } catch {
    return false;
  }
}

function collectDomImportMapKeys(): string[] {
  const keys: string[] = [];
  document.querySelectorAll('script[type="importmap"]').forEach((script) => {
    try {
      const parsed = JSON.parse(script.textContent ?? '{}') as { imports?: Record<string, string> };
      if (parsed.imports) keys.push(...Object.keys(parsed.imports));
    } catch {
      // ignore malformed script tags if any
    }
  });
  return keys;
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function decodeUtf8Base64(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

const esmBaseUrl = new URL('.', SUB_APP_ENTRIES['sub-esm']).href;

declare global {
  interface Window {
    __CONCURRENT_SHARED__?: string;
    __CONCURRENT_INDEPENDENT__?: string;
    __ESM_RACE__?: {
      verifySharedProbeBarrier(): Promise<{
        initialCollisionProbeCalls: number;
        bSettledDuringGate: boolean;
        aSettledDuringGate: boolean;
        sharedInImportMapDuringGate: boolean;
        branchA: unknown;
        branchB: unknown;
        sandboxValue: unknown;
        mainValue: unknown;
      }>;
      verifyScannerAndProbeSafety(): Promise<{
        cleanProbeCount: number;
        cleanResult: unknown;
        cleanMainLeak: unknown;
        usingResult: unknown;
        destructuringResult: unknown;
        multilineCommaResult: unknown;
        regexDivResult: unknown;
        varBlockResult: unknown;
        forAwaitResult: unknown;
        labeledForVarResult: unknown;
        exportDefaultAsyncGenResult: unknown;
        unicodeEscapeResult: unknown;
        inlineCollidingResult: unknown;
        inlineSandboxValue: unknown;
        inlineMainLeak: unknown;
      }>;
      verifyIndependentFlushBarrier(): Promise<{
        fastResult: unknown;
        slowInImportMapWhilePending: boolean;
        slowBlobCreatedWhilePending: boolean;
        slowSettledWhilePending: boolean;
        slowResult: unknown;
        slowBlobCreatedAfterRelease: boolean;
        importMapCount: number;
        sandboxValue: unknown;
        mainValue: unknown;
      }>;
      verifyThrowingOnLoadHook(): Promise<{
        entryResolved: boolean;
        entryMountExportType: string;
        entryLoadCalls: number;
        entryErrorCalls: number;
        secondLoadCalls: number;
        secondErrorCalls: number;
        thirdRan: boolean;
        dynamicErrorLoadCalls: number;
        dynamicErrorErrorCalls: number;
        dynamicErrorThrew: string;
        dynamicSyntaxLoadCalls: number;
        dynamicSyntaxErrorCalls: number;
        dynamicSyntaxThrew: string;
      }>;
      verifyLastCollisionProbeSafety(): Promise<{
        preRuntimeSideEffectsAfterLoad: number;
        preRuntimeSideEffectsAfterImport: number;
        preRuntimeResult: unknown;
        postRuntimeSideEffectsAfterLoad: number;
        postRuntimeSideEffectsAfterImport: number;
        postRuntimeResult: unknown;
      }>;
      verifySourceMapRebuildAndImportComments(): Promise<{
        base64ContainsPayloadToken: boolean;
        base64DestructuredLine: string | null;
        base64RemappedSources: unknown;
        base64RemappedMappings: unknown;
        base64RemappedUtf8Preserved: boolean;
        base64Origin: unknown;
        base64Value: unknown;
        urlMapHasRuntimeImport: boolean;
        urlMapValue: unknown;
        multiImportHookCalls: number;
        multiResolveHookCalls: number;
        multiModuleBlobsCreated: number;
        multiProbeBlobsCreated: number;
        multiProbeBlobsRevoked: number;
        multiResult: unknown;
        multiSandboxValue: unknown;
        multiMainLeak: unknown;
        crImportResult: unknown;
        crImportDestructuredWindow: boolean;
        crImportProbeCount: number;
      }>;
      verifyLazyGlobalSubscription(): Promise<{
        subscribeCallsAfterPlain: number;
        activeListenersAfterPlain: number;
        listenerInvocationsAfterPlain: number;
        plainResult: unknown;
        sandboxFoo: unknown;
        mainFooLeak: unknown;
        subscribeCallsAfterDunder: number;
        activeListenersAfterDunder: number;
        flagBeforeWrite: unknown;
        flagAfterWrite: unknown;
        mainFlagLeak: unknown;
        activeListenersAfterDispose: number;
      }>;
      verifyCleanMultiModuleStructuralGate(): Promise<{
        moduleCount: number;
        probeImportCount: number;
        probeBlobsCreated: number;
        createdBlobs: number;
        revokedBlobsAfterDispose: number;
        executedModules: unknown;
        totalSum: unknown;
        mainLeak: unknown;
      }>;
    };
  }
}

window.__ESM_RACE__ = {
  async verifySharedProbeBarrier() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;
    const sharedProbeEntered = createDeferred();
    const sharedProbeGate = createDeferred();
    const branchBCompiled = createDeferred();
    let initialCollisionProbeCalls = 0;
    let branchBProbeCalls = 0;
    let firstSharedProbePaused = false;
    let firstSharedProbeReleased = false;

    const engine = new EsmSandboxEngine({
      appName: 'esm-race-shared',
      instanceId: 1,
      entryUrl: esmBaseUrl,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'history', 'location'],
      resolveHook: (specifier, referrer) => {
        const resolved = new URL(specifier, referrer).href;
        if (referrer.endsWith('/modules/concurrent-b.js') && resolved.endsWith('/modules/shared-colliding.js')) {
          branchBCompiled.resolve();
        }
        return resolved;
      },
      moduleImporter: async (moduleUrl) => {
        if (moduleUrl.startsWith('blob:')) {
          const code = await fetch(moduleUrl).then((r) => r.text());
          const isSharedInitialCollisionProbe =
            code.includes('/__probe__') &&
            code.includes("kind: 'shared-colliding'") &&
            /const \{ [^}]*history[^}]*\} = /.test(code);

          if (isSharedInitialCollisionProbe) {
            initialCollisionProbeCalls += 1;
            if (!firstSharedProbePaused) {
              firstSharedProbePaused = true;
              sharedProbeEntered.resolve();
              await sharedProbeGate.promise;
              firstSharedProbeReleased = true;
            }
          } else if (code.includes('/__probe__') && code.includes('branchBLocal')) {
            branchBProbeCalls += 1;
          }
        }
        return nativeImport(moduleUrl);
      },
    });

    let aSettled = false;
    let bSettled = false;
    const pA = engine.import('./modules/concurrent-a.js').then((ns) => {
      aSettled = true;
      return ns;
    });
    let pB: Promise<Record<string, unknown>> | undefined;

    try {
      await waitForProbe(sharedProbeEntered.promise, [pA]);
      pB = engine.import('./modules/concurrent-b.js').then((ns) => {
        bSettled = true;
        return ns;
      });
      await waitForProbe(branchBCompiled.promise, [pA, pB]);
      // Yield microtasks so pB reaches probeModules and parks on shared-colliding's in-flight probe.
      await Promise.resolve();
      await Promise.resolve();
      if (branchBProbeCalls !== 0) {
        throw new Error(`Expected non-colliding branch B to skip its own probe, saw ${branchBProbeCalls}`);
      }

      const bSettledDuringGate = bSettled;
      const aSettledDuringGate = aSettled;
      const sharedInImportMapDuringGate = collectDomImportMapKeys().some(
        (key) => key.startsWith(engine.instanceKey) && key.endsWith('/modules/shared-colliding.js'),
      );

      if (!firstSharedProbeReleased) {
        sharedProbeGate.resolve();
      }
      const [nsA, nsB] = await Promise.all([pA, pB]);

      return {
        initialCollisionProbeCalls,
        bSettledDuringGate,
        aSettledDuringGate,
        sharedInImportMapDuringGate,
        branchA: nsA.branchA,
        branchB: nsB.branchB,
        sandboxValue: view.__CONCURRENT_SHARED__,
        mainValue: window.__CONCURRENT_SHARED__,
      };
    } finally {
      sharedProbeGate.resolve();
      await Promise.allSettled([pA, pB].filter(Boolean));
      engine.dispose();
    }
  },

  async verifyScannerAndProbeSafety() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;
    view.history = window.history;

    const host = window as unknown as Record<string, unknown>;
    delete host.__E2E_CLEAN_MARKER__;
    delete host.__E2E_INLINE_VAL__;

    const base = 'https://scanner-e2e.local/';
    const sources: Record<string, string> = {
      [`${base}clean.js`]: [
        `export function localOnly() {`,
        `  var history = 'fn-var';`,
        `  const location = 'fn-const';`,
        `  return history + ':' + location;`,
        `}`,
        `export const arrowOnly = () => {`,
        `  var window = { ok: 'arrow-var' };`,
        `  return window.ok;`,
        `};`,
        `const tpl = \`\${1} " const history = 1\`;`,
        `window.__E2E_CLEAN_MARKER__ = localOnly() + '|' + arrowOnly();`,
        `export const result = window.__E2E_CLEAN_MARKER__ + '|' + (tpl.length > 0);`,
      ].join('\n'),
      [`${base}using.js`]: [
        `let disposed = false;`,
        `using history = { tag: 'using-ok', [Symbol.dispose]() { disposed = true; } };`,
        `window.__E2E_USING__ = history.tag;`,
        `export const value = history.tag + ':' + disposed;`,
      ].join('\n'),
      [`${base}destructuring.js`]: [
        `const opts = { history: 'destr-ok' };`,
        `const { base = '/', history } = opts;`,
        `window.__E2E_DESTR__ = base + history;`,
        `export const value = window.__E2E_DESTR__;`,
      ].join('\n'),
      [`${base}multiline-comma.js`]: [
        `let a = 1`,
        `, history = 'comma-ok';`,
        `window.__E2E_COMMA__ = a + ':' + history;`,
        `export const value = window.__E2E_COMMA__;`,
      ].join('\n'),
      [`${base}regex-div.js`]: [
        `const ok = true, s = '"', a = 2, b = 4;`,
        `const matched = ok ? /"/.test(s) : false;`,
        `if (ok) /"/.test(s); const history = 're-ok';`,
        `const q = (a + b) / 2; const r = 1 / 2;`,
        `window.__E2E_RE__ = history + ':' + matched + ':' + q + ':' + r;`,
        `export const value = window.__E2E_RE__;`,
      ].join('\n'),
      [`${base}var-block.js`]: [
        `function setup() {}`,
        `setup()`,
        `{ var history = 'var-block-ok'; }`,
        `window.__E2E_VAR_BLOCK__ = history;`,
        `export const value = window.__E2E_VAR_BLOCK__;`,
      ].join('\n'),
      [`${base}for-await.js`]: [
        `for await (const x of [1]) { var history = 'for-await-' + x; }`,
        `window.__E2E_FOR_AWAIT__ = history;`,
        `export const value = window.__E2E_FOR_AWAIT__;`,
      ].join('\n'),
      [`${base}labeled-for-var.js`]: [
        `L: for (var history of ['label-ok']) {}`,
        `window.__E2E_LABEL__ = history;`,
        `export const value = window.__E2E_LABEL__;`,
      ].join('\n'),
      [`${base}export-default-gen.js`]: [
        `export default async function* history() { yield 'gen-ok'; }`,
        `window.__E2E_GEN__ = typeof history;`,
      ].join('\n'),
      [`${base}unicode-escape.js`]: [
        `const \\u0068istory = 'unicode-ok';`,
        `window.__E2E_UNICODE__ = history;`,
        `export const value = window.__E2E_UNICODE__;`,
      ].join('\n'),
    };

    let cleanProbeCount = 0;
    const engine = new EsmSandboxEngine({
      appName: 'esm-scanner-safety',
      instanceId: 4,
      entryUrl: base,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'history', 'location'],
      importHook: async (specifier) => {
        const source = sources[specifier];
        if (source === undefined) throw new Error(`missing fixture ${specifier}`);
        return { source };
      },
      moduleImporter: async (moduleUrl) => {
        if (moduleUrl.startsWith('blob:')) {
          const code = await fetch(moduleUrl).then((r) => r.text());
          if (code.includes('/__probe__') && code.includes('sourceURL=https://scanner-e2e.local/clean.js')) {
            cleanProbeCount += 1;
          }
        }
        return nativeImport(moduleUrl);
      },
    });

    try {
      // 1. Clean module zero-probe fast path (also publishes runtime into import map)
      const cleanNs = await engine.import('./clean.js');

      // 2. All edge-case colliding modules in a real browser engine. The `using`
      // sub-case only runs where the engine parses `using` declarations; elsewhere
      // it reports a sentinel instead of failing the whole verification.
      const usingResult = supportsUsingDeclarations() ? (await engine.import('./using.js')).value : 'using-unsupported';
      const destrNs = await engine.import('./destructuring.js');
      const commaNs = await engine.import('./multiline-comma.js');
      const reNs = await engine.import('./regex-div.js');
      const varBlockNs = await engine.import('./var-block.js');
      const forAwaitNs = await engine.import('./for-await.js');
      const labelNs = await engine.import('./labeled-for-var.js');
      const genNs = await engine.import('./export-default-gen.js');
      const genIter = (genNs.default as () => AsyncGenerator<string>)();
      const genFirst = (await genIter.next()).value;
      const unicodeNs = await engine.import('./unicode-escape.js');

      // 3. Inline colliding module
      const inlineNs = await engine.evaluateModuleScript({
        code: `const history = 'inline-ok';\nwindow.__E2E_INLINE_VAL__ = history;\nexport const value = history;`,
        baseUrl: base,
      });

      return {
        cleanProbeCount,
        cleanResult: cleanNs.result,
        cleanMainLeak: host.__E2E_CLEAN_MARKER__,
        usingResult,
        destructuringResult: destrNs.value,
        multilineCommaResult: commaNs.value,
        regexDivResult: reNs.value,
        varBlockResult: varBlockNs.value,
        forAwaitResult: forAwaitNs.value,
        labeledForVarResult: labelNs.value,
        exportDefaultAsyncGenResult: genFirst,
        unicodeEscapeResult: unicodeNs.value,
        inlineCollidingResult: inlineNs.value,
        inlineSandboxValue: view.__E2E_INLINE_VAL__,
        inlineMainLeak: host.__E2E_INLINE_VAL__,
      };
    } finally {
      delete host.__E2E_CLEAN_MARKER__;
      delete host.__E2E_INLINE_VAL__;
      engine.dispose();
    }
  },

  async verifyIndependentFlushBarrier() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;
    const slowProbeEntered = createDeferred();
    const slowProbeGate = createDeferred();
    let pausedOnce = false;
    let slowFinalBlobCreated = false;

    const engine = new EsmSandboxEngine({
      appName: 'esm-race-independent',
      instanceId: 2,
      entryUrl: esmBaseUrl,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'history', 'location'],
      createModuleUrl: (code) => {
        if (!code.includes('/__probe__') && code.includes("kind: 'independent-colliding'")) {
          slowFinalBlobCreated = true;
        }
        return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      },
      moduleImporter: async (moduleUrl) => {
        if (moduleUrl.startsWith('blob:')) {
          const code = await fetch(moduleUrl).then((r) => r.text());
          if (!pausedOnce && code.includes('/__probe__') && code.includes("kind: 'independent-colliding'")) {
            pausedOnce = true;
            slowProbeEntered.resolve();
            await slowProbeGate.promise;
          }
        }
        return nativeImport(moduleUrl);
      },
    });

    let slowSettled = false;
    const pSlow = engine.import('./modules/independent-colliding.js').then((ns) => {
      slowSettled = true;
      return ns;
    });

    try {
      await waitForProbe(slowProbeEntered.promise, [pSlow]);
      const nsFast = await engine.import('./modules/independent-fast.js');
      const slowInImportMapWhilePending = collectDomImportMapKeys().some(
        (key) => key.startsWith(engine.instanceKey) && key.endsWith('/modules/independent-colliding.js'),
      );
      const slowBlobCreatedWhilePending = slowFinalBlobCreated;
      const slowSettledWhilePending = slowSettled;

      slowProbeGate.resolve();
      const nsSlow = await pSlow;
      const slowBlobCreatedAfterRelease = slowFinalBlobCreated;
      const importMapCount = document.querySelectorAll('script[type="importmap"][data-qiankun="esm"]').length;

      return {
        fastResult: nsFast.independentFast,
        slowInImportMapWhilePending,
        slowBlobCreatedWhilePending,
        slowSettledWhilePending,
        slowResult: nsSlow.independentColliding,
        slowBlobCreatedAfterRelease,
        importMapCount,
        sandboxValue: view.__CONCURRENT_INDEPENDENT__,
        mainValue: window.__CONCURRENT_INDEPENDENT__,
      };
    } finally {
      slowProbeGate.resolve();
      await Promise.allSettled([pSlow]);
      engine.dispose();
    }
  },

  async verifyThrowingOnLoadHook() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;

    const engine = new EsmSandboxEngine({
      appName: 'esm-throwing-onload',
      instanceId: 3,
      entryUrl: esmBaseUrl,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'location'],
    });

    let entryLoadCalls = 0;
    let entryErrorCalls = 0;
    let secondLoadCalls = 0;
    let secondErrorCalls = 0;
    let thirdRan = false;
    const thirdSettled = createDeferred();
    let dynamicErrorLoadCalls = 0;
    let dynamicErrorErrorCalls = 0;
    let dynamicErrorThrew = 'none';
    let dynamicSyntaxLoadCalls = 0;
    let dynamicSyntaxErrorCalls = 0;
    let dynamicSyntaxThrew = 'none';

    try {
      engine.registerDocumentModule({
        url: './entry.js',
        baseUrl: esmBaseUrl,
        isEntry: true,
        onLoad: () => {
          entryLoadCalls += 1;
          throw new Error('entry onLoad threw');
        },
        onError: () => {
          entryErrorCalls += 1;
        },
      });
      engine.registerDocumentModule({
        url: './modules/independent-fast.js',
        baseUrl: esmBaseUrl,
        onLoad: () => {
          secondLoadCalls += 1;
          throw new SyntaxError('second onLoad threw syntax');
        },
        onError: () => {
          secondErrorCalls += 1;
        },
      });
      engine.registerDocumentModule({
        code: 'window.__THIRD_DOC_MODULE__ = true;',
        baseUrl: esmBaseUrl,
        onLoad: () => {
          thirdRan = view.__THIRD_DOC_MODULE__ === true;
          thirdSettled.resolve();
        },
        onError: () => {
          thirdSettled.resolve();
        },
      });

      let entryResolved = false;
      let entryMountExportType = 'none';
      try {
        const entryNs = await engine.importDocumentModules();
        entryResolved = true;
        entryMountExportType = typeof entryNs?.mount;
      } catch {
        entryResolved = false;
      }

      await thirdSettled.promise;

      try {
        await engine.evaluateModuleScript({
          url: './modules/independent-fast.js',
          baseUrl: esmBaseUrl,
          onLoad: () => {
            dynamicErrorLoadCalls += 1;
            throw new Error('dynamic onLoad threw');
          },
          onError: () => {
            dynamicErrorErrorCalls += 1;
          },
        });
      } catch (e) {
        dynamicErrorThrew = e instanceof Error ? e.message : String(e);
      }

      try {
        await engine.evaluateModuleScript({
          url: './modules/independent-fast.js',
          baseUrl: esmBaseUrl,
          onLoad: () => {
            dynamicSyntaxLoadCalls += 1;
            throw new SyntaxError('dynamic onLoad threw syntax');
          },
          onError: () => {
            dynamicSyntaxErrorCalls += 1;
          },
        });
      } catch (e) {
        dynamicSyntaxThrew = e instanceof Error ? e.message : String(e);
      }

      return {
        entryResolved,
        entryMountExportType,
        entryLoadCalls,
        entryErrorCalls,
        secondLoadCalls,
        secondErrorCalls,
        thirdRan,
        dynamicErrorLoadCalls,
        dynamicErrorErrorCalls,
        dynamicErrorThrew,
        dynamicSyntaxLoadCalls,
        dynamicSyntaxErrorCalls,
        dynamicSyntaxThrew,
      };
    } finally {
      engine.dispose();
    }
  },

  async verifyLastCollisionProbeSafety() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;
    view.history = window.history;

    const host = window as unknown as Record<string, unknown>;
    delete host.__E2E_L3_LAST_SE__;
    delete host.__E2E_L3_POST_SE__;
    delete host.__E2E_L3_RUNTIME_READY__;

    const base = 'https://l3-probe-safety.local/';
    const sources: Record<string, string> = {
      [`${base}last-collision-pre.js`]: [
        `const history = { ok: 'last-collision-ok' };`,
        `globalThis.__E2E_L3_LAST_SE__ = (globalThis.__E2E_L3_LAST_SE__ || 0) + 1;`,
        `export const value = history.ok;`,
      ].join('\n'),
      [`${base}publish-runtime.js`]: [`window.__E2E_L3_RUNTIME_READY__ = true;`, `export const ready = true;`].join(
        '\n',
      ),
      [`${base}last-collision-post.js`]: [
        `const history = { ok: 'post-runtime-ok' };`,
        `globalThis.__E2E_L3_POST_SE__ = (globalThis.__E2E_L3_POST_SE__ || 0) + 1;`,
        `export const value = history.ok;`,
      ].join('\n'),
    };

    const engine = new EsmSandboxEngine({
      appName: 'esm-l3-probe-safety',
      instanceId: 10,
      entryUrl: base,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'history', 'location'],
      importHook: async (specifier) => {
        const source = sources[specifier];
        if (source === undefined) throw new Error(`missing fixture ${specifier}`);
        return { source };
      },
    });

    try {
      // 1. Before runtime module is published in the DOM import map
      await engine.load('./last-collision-pre.js');
      const preRuntimeSideEffectsAfterLoad = Number(host.__E2E_L3_LAST_SE__ ?? 0);
      const preNs = await engine.import('./last-collision-pre.js');
      const preRuntimeSideEffectsAfterImport = Number(host.__E2E_L3_LAST_SE__ ?? 0);

      // 2. Publish the per-instance runtime module into the import map
      await engine.import('./publish-runtime.js');

      // 3. After runtime module is already published in the DOM import map
      await engine.load('./last-collision-post.js');
      const postRuntimeSideEffectsAfterLoad = Number(host.__E2E_L3_POST_SE__ ?? 0);
      const postNs = await engine.import('./last-collision-post.js');
      const postRuntimeSideEffectsAfterImport = Number(host.__E2E_L3_POST_SE__ ?? 0);

      return {
        preRuntimeSideEffectsAfterLoad,
        preRuntimeSideEffectsAfterImport,
        preRuntimeResult: preNs.value,
        postRuntimeSideEffectsAfterLoad,
        postRuntimeSideEffectsAfterImport,
        postRuntimeResult: postNs.value,
      };
    } finally {
      delete host.__E2E_L3_LAST_SE__;
      delete host.__E2E_L3_POST_SE__;
      delete host.__E2E_L3_RUNTIME_READY__;
      engine.dispose();
    }
  },

  async verifySourceMapRebuildAndImportComments() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;
    view.history = window.history;

    const host = window as unknown as Record<string, unknown>;
    delete host.__E2E_L3_MULTI__;

    const base = 'https://l3-rewrite.local/';
    const viteSourceMap = {
      version: 3,
      sources: ['./src/sourcemap-base64.ts'],
      names: ['origin', 'value'],
      mappings: 'AAAA',
      sourcesContent: ['// 中文 🚀\nexport const fn = () => x > 1 ? a : b; // ?>~?>~ ?>~?>~'],
    };
    const viteBase64Map = encodeUtf8Base64(JSON.stringify(viteSourceMap));
    const base64ContainsPayloadToken = /\bPn4\b/.test(viteBase64Map) && /\bfj8\b/.test(viteBase64Map);
    const urlEncodedMap = encodeURI(
      JSON.stringify({
        version: 3,
        sources: ['./window/fetch/Notification/__FAKE_MAP_FLAG__.ts'],
        mappings: 'AAAA',
      }),
    );

    const sources: Record<string, string> = {
      [`${base}sourcemap-base64.js`]: [
        `export const origin = location.origin;`,
        `export const value = 'map-ok';`,
        `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${viteBase64Map}`,
      ].join('\n'),
      [`${base}sourcemap-url.js`]: [
        `export const value = 'url-map-ok';`,
        `//# sourceMappingURL=data:application/json,${urlEncodedMap}`,
      ].join('\n'),
      [`${base}multi-dep.js`]: `export const depTag = 'dep-ok';`,
      [`${base}multi-collision.js`]: [
        `import { depTag } from './multi-dep.js';`,
        `const history = 'local-history';`,
        `const location = 'local-location';`,
        `window.__E2E_L3_MULTI__ = \`\${depTag}:\${history}:\${location}\`;`,
        `export const value = window.__E2E_L3_MULTI__;`,
      ].join('\n'),
      [`${base}cr-dep.js`]: `export const x = 'cr-import-window';`,
      [`${base}cr-import.js`]: `import { x as //c\rwindow } from './cr-dep.js';\nexport const value = window;\n`,
    };

    let multiImportHookCalls = 0;
    let multiResolveHookCalls = 0;
    let multiModuleBlobsCreated = 0;
    let multiProbeBlobsCreated = 0;
    let multiProbeBlobsRevoked = 0;
    let crImportProbeCount = 0;
    const multiProbeUrls = new Set<string>();
    const createdCodeByUrl = new Map<string, string>();

    const engine = new EsmSandboxEngine({
      appName: 'esm-l3-rewrite',
      instanceId: 11,
      entryUrl: base,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'history', 'location', 'fetch', 'Notification', 'Pn4', 'fj8', 'base64'],
      resolveHook: (specifier, referrer) => {
        if (specifier === './multi-dep.js' && referrer === `${base}multi-collision.js`) {
          multiResolveHookCalls += 1;
        }
        return new URL(specifier, referrer).href;
      },
      importHook: async (specifier) => {
        if (specifier === `${base}multi-collision.js`) {
          multiImportHookCalls += 1;
        }
        const source = sources[specifier];
        if (source === undefined) throw new Error(`missing fixture ${specifier}`);
        return { source };
      },
      createModuleUrl: (code) => {
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        const isProbe = code.includes('/__probe__');
        if (code.includes(`sourceURL=${base}multi-collision.js`)) {
          if (isProbe) {
            multiProbeBlobsCreated += 1;
            multiProbeUrls.add(url);
          } else {
            multiModuleBlobsCreated += 1;
          }
        }
        if (!isProbe) {
          const sourceUrlMatch = /\/\/# sourceURL=(\S+)/.exec(code);
          if (sourceUrlMatch?.[1]) {
            createdCodeByUrl.set(sourceUrlMatch[1], code);
          }
        }
        return url;
      },
      revokeModuleUrl: (url) => {
        if (multiProbeUrls.delete(url)) {
          multiProbeBlobsRevoked += 1;
        }
        URL.revokeObjectURL(url);
      },
      moduleImporter: async (moduleUrl) => {
        if (moduleUrl.startsWith('blob:')) {
          const code = await fetch(moduleUrl).then((r) => r.text());
          if (code.includes('/__probe__') && code.includes(`sourceURL=${base}cr-import.js`)) {
            crImportProbeCount += 1;
          }
        }
        return nativeImport(moduleUrl);
      },
    });

    try {
      const base64Ns = await engine.import('./sourcemap-base64.js');
      const urlMapNs = await engine.import('./sourcemap-url.js');
      const multiNs = await engine.import('./multi-collision.js');
      const crNs = await engine.import('./cr-import.js');

      const base64Code = createdCodeByUrl.get(`${base}sourcemap-base64.js`) ?? '';
      const base64DestructuredMatch = /const \{[^}]+\} = __qk_view;/.exec(base64Code);
      const remappedMapMatch = /\/\/# sourceMappingURL=data:application\/json;base64,(\S+)/.exec(base64Code);
      const parsedRemappedMap = remappedMapMatch?.[1]
        ? (JSON.parse(decodeUtf8Base64(remappedMapMatch[1])) as {
            sources?: unknown;
            mappings?: unknown;
            sourcesContent?: unknown[];
          })
        : undefined;

      const urlMapCode = createdCodeByUrl.get(`${base}sourcemap-url.js`) ?? '';
      const crImportCode = createdCodeByUrl.get(`${base}cr-import.js`) ?? '';

      return {
        base64ContainsPayloadToken,
        base64DestructuredLine: base64DestructuredMatch?.[0] ?? null,
        base64RemappedSources: parsedRemappedMap?.sources,
        base64RemappedMappings: parsedRemappedMap?.mappings,
        base64RemappedUtf8Preserved:
          typeof parsedRemappedMap?.sourcesContent?.[0] === 'string' &&
          parsedRemappedMap.sourcesContent[0].includes('中文 🚀'),
        base64Origin: base64Ns.origin,
        base64Value: base64Ns.value,
        urlMapHasRuntimeImport: urlMapCode.includes('__qk_view'),
        urlMapValue: urlMapNs.value,
        multiImportHookCalls,
        multiResolveHookCalls,
        multiModuleBlobsCreated,
        multiProbeBlobsCreated,
        multiProbeBlobsRevoked,
        multiResult: multiNs.value,
        multiSandboxValue: view.__E2E_L3_MULTI__,
        multiMainLeak: host.__E2E_L3_MULTI__,
        crImportResult: crNs.value,
        crImportDestructuredWindow: /const \{[^}]*\bwindow\b[^}]*\} = __qk_view/.test(crImportCode),
        crImportProbeCount,
      };
    } finally {
      delete host.__E2E_L3_MULTI__;
      engine.dispose();
    }
  },

  async verifyLazyGlobalSubscription() {
    const listeners = new Set<(prop: PropertyKey) => void>();
    let subscribeCalls = 0;
    let listenerInvocations = 0;

    const target: Record<PropertyKey, unknown> = {};
    const view = new Proxy(target, {
      set(t, prop, value) {
        t[prop] = value;
        listeners.forEach((fn) => {
          listenerInvocations += 1;
          fn(prop);
        });
        return true;
      },
    });
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;

    const host = window as unknown as Record<string, unknown>;
    delete host.foo;
    delete host.__L3_LIVE_FLAG__;

    const base = 'https://l3-lazy-sub.local/';
    const sources: Record<string, string> = {
      [`${base}no-dunder.js`]: [`window.foo = 1;`, `export const value = window.foo;`].join('\n'),
      [`${base}with-dunder.js`]: [
        `export const readFlag = () => __L3_LIVE_FLAG__;`,
        `export const writeFlag = (next) => {`,
        `  window.__L3_LIVE_FLAG__ = next;`,
        `};`,
      ].join('\n'),
    };

    const engine = new EsmSandboxEngine({
      appName: 'esm-l3-lazy-sub',
      instanceId: 12,
      entryUrl: base,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'location'],
      subscribeGlobalSets: (listener) => {
        subscribeCalls += 1;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      importHook: async (specifier) => {
        const source = sources[specifier];
        if (source === undefined) throw new Error(`missing fixture ${specifier}`);
        return { source };
      },
    });

    try {
      const plainNs = await engine.import('./no-dunder.js');
      const subscribeCallsAfterPlain = subscribeCalls;
      const activeListenersAfterPlain = listeners.size;
      const listenerInvocationsAfterPlain = listenerInvocations;

      const dunderNs = await engine.import('./with-dunder.js');
      const subscribeCallsAfterDunder = subscribeCalls;
      const activeListenersAfterDunder = listeners.size;
      const readFlag = dunderNs.readFlag as () => unknown;
      const writeFlag = dunderNs.writeFlag as (next: string) => void;
      const flagBeforeWrite = readFlag();
      writeFlag('refreshed-ok');
      const flagAfterWrite = readFlag();

      engine.dispose();
      const activeListenersAfterDispose = listeners.size;

      return {
        subscribeCallsAfterPlain,
        activeListenersAfterPlain,
        listenerInvocationsAfterPlain,
        plainResult: plainNs.value,
        sandboxFoo: view.foo,
        mainFooLeak: host.foo,
        subscribeCallsAfterDunder,
        activeListenersAfterDunder,
        flagBeforeWrite,
        flagAfterWrite,
        mainFlagLeak: host.__L3_LIVE_FLAG__,
        activeListenersAfterDispose,
      };
    } finally {
      delete host.foo;
      delete host.__L3_LIVE_FLAG__;
      engine.dispose();
    }
  },

  async verifyCleanMultiModuleStructuralGate() {
    const view: Record<string, unknown> = {};
    view.window = view;
    view.self = view;
    view.globalThis = view;
    view.location = window.location;
    view.history = window.history;

    const host = window as unknown as Record<string, unknown>;
    delete host.__E2E_L4_GRAPH_COUNT__;

    const moduleCount = 20;
    const base = 'https://l4-clean-graph.local/';
    const sources: Record<string, string> = {};

    sources[`${base}mod-19.js`] = [
      `export function computeLeaf() {`,
      `  var history = 19;`,
      `  const location = 'leaf';`,
      `  return location.length > 0 ? history : 0;`,
      `}`,
      `window.__E2E_L4_GRAPH_COUNT__ = (window.__E2E_L4_GRAPH_COUNT__ || 0) + 1;`,
      `export const value = computeLeaf();`,
    ].join('\n');

    for (let i = 1; i <= 18; i += 1) {
      sources[`${base}mod-${i}.js`] = [
        `import { value as leafValue } from './mod-19.js';`,
        `class Helper${i} {`,
        `  read() {`,
        `    const location = '${i}';`,
        `    const readLocal = () => {`,
        `      var history = ${i};`,
        `      return history;`,
        `    };`,
        `    return location.length > 0 && leafValue === 19 ? readLocal() : 0;`,
        `  }`,
        `}`,
        `const helper = new Helper${i}();`,
        `window.__E2E_L4_GRAPH_COUNT__ = (window.__E2E_L4_GRAPH_COUNT__ || 0) + 1;`,
        `export const value = location.protocol ? helper.read() : 0;`,
      ].join('\n');
    }

    const entryImports: string[] = [];
    const entryVars: string[] = [];
    for (let i = 1; i <= 19; i += 1) {
      entryImports.push(`import { value as v${i} } from './mod-${i}.js';`);
      entryVars.push(`v${i}`);
    }
    sources[`${base}entry.js`] = [
      ...entryImports,
      `const sumAll = () => {`,
      `  var window = { bias: 0 };`,
      `  return ${entryVars.join(' + ')} + window.bias;`,
      `};`,
      `window.__E2E_L4_GRAPH_COUNT__ = (window.__E2E_L4_GRAPH_COUNT__ || 0) + 1;`,
      `export const total = sumAll();`,
    ].join('\n');

    let probeImportCount = 0;
    let probeBlobsCreated = 0;
    let createdBlobs = 0;
    let revokedBlobs = 0;

    const engine = new EsmSandboxEngine({
      appName: 'esm-l4-clean-graph-gate',
      instanceId: 13,
      entryUrl: base,
      fetch: window.fetch.bind(window),
      getGlobalsView: () => view,
      globalsBaseSet: ['window', 'history', 'location'],
      importHook: async (specifier) => {
        const source = sources[specifier];
        if (source === undefined) throw new Error(`missing fixture ${specifier}`);
        return { source };
      },
      createModuleUrl: (code) => {
        createdBlobs += 1;
        if (code.includes('/__probe__')) {
          probeBlobsCreated += 1;
        }
        return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      },
      revokeModuleUrl: (url) => {
        revokedBlobs += 1;
        URL.revokeObjectURL(url);
      },
      moduleImporter: async (moduleUrl) => {
        if (moduleUrl.startsWith('blob:')) {
          const code = await fetch(moduleUrl).then((r) => r.text());
          if (code.includes('/__probe__')) {
            probeImportCount += 1;
          }
        }
        return nativeImport(moduleUrl);
      },
    });

    try {
      const entryNs = await engine.import('./entry.js');
      const executedModules = view.__E2E_L4_GRAPH_COUNT__;
      const mainLeak = host.__E2E_L4_GRAPH_COUNT__;
      engine.dispose();

      return {
        moduleCount,
        probeImportCount,
        probeBlobsCreated,
        createdBlobs,
        revokedBlobsAfterDispose: revokedBlobs,
        executedModules,
        totalSum: entryNs.total,
        mainLeak,
      };
    } finally {
      delete host.__E2E_L4_GRAPH_COUNT__;
      engine.dispose();
    }
  },
};
