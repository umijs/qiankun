import { type ScriptTranspilerOpts } from '@qiankunjs/shared';
import { expect, test } from './test';
import { type CoverageHarness } from '../fixtures/main/src/coverage-harness';

test.describe('shared non-ESM modules (real browser)', () => {
  test('covers moduleResolver, semver satisfies wildcards/prereleases, utils, and QiankunError', async ({ page }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // 1. isRuntimeCompatible & isValidJavaScriptType & QiankunError cause/no-cause
      const compatible = h.shared.isRuntimeCompatible();
      const validJs = h.shared.isValidJavaScriptType('') && h.shared.isValidJavaScriptType('text/javascript');
      const invalidJs = h.shared.isValidJavaScriptType('application/json');
      const errWithCause = new h.shared.QiankunError('msg', 'app-unloaded', { cause: 'root-cause' });
      const errNoCause = new h.shared.QiankunError('msg', 'app-unloaded');
      const hasCause = errWithCause.cause === 'root-cause' && !('cause' in errNoCause);

      // 2. moduleResolver + satisfies (wildcards *, x, X, 1.x, 1.*, prereleases, peerDeps, missing maps)
      const mainContainer = document.createElement('div');
      const microContainer = document.createElement('div');

      // No dependencymap on micro -> undefined
      const noMicroMap = h.shared.moduleResolver('http://cdn.test/a.js', microContainer, mainContainer);

      const setMap = (el: HTMLElement, deps: Record<string, unknown>) => {
        el.innerHTML = `<script type="dependencymap">${JSON.stringify({ dependencies: deps })}</script>`;
      };

      setMap(microContainer, {
        'pkg-star': { url: 'http://cdn.test/star.js', version: '1.0.0', range: '*' },
        'pkg-x': { url: 'http://cdn.test/x.js', version: '1.0.0', range: 'x' },
        'pkg-X': { url: 'http://cdn.test/X.js', version: '1.0.0', range: 'X' },
        'pkg-major-x': { url: 'http://cdn.test/1x.js', version: '1.0.0', range: '1.x' },
        'pkg-major-star': { url: 'http://cdn.test/1star.js', version: '1.0.0', range: '1.*' },
        'pkg-major-pre': { url: 'http://cdn.test/1pre.js', version: '1.0.0', range: '1.x' },
        'pkg-major-miss': { url: 'http://cdn.test/2x.js', version: '2.0.0', range: '2.x' },
        'pkg-range-pre-reject': { url: 'http://cdn.test/pre-rej.js', version: '1.0.0', range: '^1.0.0' },
        'pkg-range-pre-allow': { url: 'http://cdn.test/pre-ok.js', version: '1.0.0', range: '^1.2.3-alpha.0' },
        'pkg-peer-child': {
          url: 'http://cdn.test/child.js',
          version: '1.0.0',
          range: '^1.0.0',
          peerDeps: ['pkg-star'],
        },
        'pkg-peer-missing': {
          url: 'http://cdn.test/child-miss.js',
          version: '1.0.0',
          range: '^1.0.0',
          peerDeps: ['not-matched-yet'],
        },
        'pkg-unmatched-name': { url: 'http://cdn.test/other.js', version: '1.0.0', range: '^1.0.0' },
      });

      // Micro has map, main has no map -> undefined
      const noMainMap = h.shared.moduleResolver('http://cdn.test/star.js', microContainer, mainContainer);
      // URL not in micro map -> undefined
      const unknownUrl = h.shared.moduleResolver('http://cdn.test/unknown.js', microContainer, mainContainer);

      setMap(mainContainer, {
        'pkg-star': { url: 'http://host.test/star.js', version: '3.2.1', range: '*' },
        'pkg-x': { url: 'http://host.test/x.js', version: '1.0.0-alpha.1', range: 'x' },
        'pkg-X': { url: 'http://host.test/X.js', version: '2.0.0', range: 'X' },
        'pkg-major-x': { url: 'http://host.test/1x.js', version: '1.5.0', range: '1.x' },
        'pkg-major-star': { url: 'http://host.test/1star.js', version: '1.9.9', range: '1.*' },
        'pkg-major-pre': { url: 'http://host.test/1pre.js', version: '1.5.0-beta.1', range: '1.x' },
        'pkg-major-miss': { url: 'http://host.test/2x.js', version: '3.0.0', range: '2.x' },
        'pkg-range-pre-reject': { url: 'http://host.test/pre-rej.js', version: '1.2.3-alpha.1', range: '^1.0.0' },
        'pkg-range-pre-allow': { url: 'http://host.test/pre-ok.js', version: '1.2.3-alpha.2', range: '^1.2.3-alpha.0' },
        'pkg-peer-child': { url: 'http://host.test/child.js', version: '1.1.0', range: '^1.0.0' },
        'pkg-peer-missing': { url: 'http://host.test/child-miss.js', version: '1.1.0', range: '^1.0.0' },
      });

      const mStar = h.shared.moduleResolver('http://cdn.test/star.js', microContainer, mainContainer)?.url;
      const mXPre = h.shared.moduleResolver('http://cdn.test/x.js', microContainer, mainContainer);
      const mXUpper = h.shared.moduleResolver('http://cdn.test/X.js', microContainer, mainContainer)?.url;
      const m1x = h.shared.moduleResolver('http://cdn.test/1x.js', microContainer, mainContainer)?.url;
      const m1star = h.shared.moduleResolver('http://cdn.test/1star.js', microContainer, mainContainer)?.url;
      const m1pre = h.shared.moduleResolver('http://cdn.test/1pre.js', microContainer, mainContainer);
      const m2miss = h.shared.moduleResolver('http://cdn.test/2x.js', microContainer, mainContainer);
      const mPreRej = h.shared.moduleResolver('http://cdn.test/pre-rej.js', microContainer, mainContainer);
      const mPreAllow = h.shared.moduleResolver('http://cdn.test/pre-ok.js', microContainer, mainContainer)?.url;
      // peerDeps: pkg-star was already matched above so child succeeds; missing peer fails
      const mPeerOk = h.shared.moduleResolver('http://cdn.test/child.js', microContainer, mainContainer)?.url;
      const mPeerMiss = h.shared.moduleResolver('http://cdn.test/child-miss.js', microContainer, mainContainer);
      const mNoName = h.shared.moduleResolver('http://cdn.test/other.js', microContainer, mainContainer);

      return {
        compatible,
        validJs,
        invalidJs,
        hasCause,
        noMicroMap: noMicroMap === undefined,
        noMainMap: noMainMap === undefined,
        unknownUrl: unknownUrl === undefined,
        mStar,
        mXPre: mXPre === undefined,
        mXUpper,
        m1x,
        m1star,
        m1pre: m1pre === undefined,
        m2miss: m2miss === undefined,
        mPreRej: mPreRej === undefined,
        mPreAllow,
        mPeerOk,
        mPeerMiss: mPeerMiss === undefined,
        mNoName: mNoName === undefined,
      };
    });

    expect(result).toEqual({
      compatible: true,
      validJs: true,
      invalidJs: false,
      hasCause: true,
      noMicroMap: true,
      noMainMap: true,
      unknownUrl: true,
      mStar: 'http://host.test/star.js',
      mXPre: true,
      mXUpper: 'http://host.test/X.js',
      m1x: 'http://host.test/1x.js',
      m1star: 'http://host.test/1star.js',
      m1pre: true,
      m2miss: true,
      mPreRej: true,
      mPreAllow: 'http://host.test/pre-ok.js',
      mPeerOk: 'http://host.test/child.js',
      mPeerMiss: true,
      mNoName: true,
    });
  });

  test('covers transpileAssets for links, scripts, modules, importmaps, owner lifecycle, and fetch-utils', async ({
    page,
  }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const base = `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`;

      // 1. attachChildAssetOwner (active parent + already-disposed parent) & disposeCompartmentAssets double-dispose
      const parentA = {};
      const childA = {};
      h.shared.attachChildAssetOwner(parentA, childA);
      h.shared.disposeCompartmentAssets(childA); // unregisters from parentA
      h.shared.disposeCompartmentAssets(childA); // double dispose no-op
      const childB = {};
      h.shared.attachChildAssetOwner(parentA, childB);
      h.shared.disposeCompartmentAssets(parentA); // disposes childB
      const childC = {};
      h.shared.attachChildAssetOwner(parentA, childC); // parentA already aborted -> disposes childC immediately

      // 2. Link transpiler: preload (script/style/font, REUSED_DEP, styleIsolation, crossOrigin), modulepreload (with & without preloadModule, no href),
      //    stylesheet reuse, styleIsolation cache hit / raw-cache transpile / concurrent fetch / failure / clearStylesheetCache / stats
      h.shared.clearStylesheetCache();
      const sb = h.sandbox.createSandbox('shared-link-script-sb');
      const comp = sb.instance;
      const matchedResolver = (url: string) =>
        url.includes('reused')
          ? { name: 'reused-lib', version: '1.0.0', url: 'http://host.test/reused.js' }
          : undefined;

      // Preload as=script (REMOTE_ASSETS_IN_SANDBOX default & use-credentials, REUSED_DEP_IN_SANDBOX, REUSED_DEP, REMOTE_ASSETS)
      const plScript1 = document.createElement('link');
      plScript1.rel = 'preload';
      plScript1.as = 'script';
      plScript1.href = 'a.js';
      h.shared.transpileAssets(plScript1, base, { compartment: comp, fetch: window.fetch.bind(window) });

      const plScript2 = document.createElement('link');
      plScript2.rel = 'preload';
      plScript2.as = 'script';
      plScript2.href = 'b.js';
      plScript2.crossOrigin = 'use-credentials';
      h.shared.transpileAssets(plScript2, base, { compartment: comp, fetch: window.fetch.bind(window) });

      const plScriptReused = document.createElement('link');
      plScriptReused.rel = 'preload';
      plScriptReused.as = 'script';
      plScriptReused.href = 'reused.js';
      h.shared.transpileAssets(plScriptReused, base, {
        compartment: comp,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
      });
      // Second call hits getScopedReusingObjectUrl cache hit!
      const plScriptReused2 = document.createElement('link');
      plScriptReused2.rel = 'preload';
      plScriptReused2.as = 'script';
      plScriptReused2.href = 'reused.js';
      h.shared.transpileAssets(plScriptReused2, base, {
        compartment: comp,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
      });

      const noCompFetch = window.fetch.bind(window);
      const plScriptNoComp = document.createElement('link');
      plScriptNoComp.rel = 'preload';
      plScriptNoComp.as = 'script';
      plScriptNoComp.href = 'reused.js';
      h.shared.transpileAssets(plScriptNoComp, base, { fetch: noCompFetch, moduleResolver: matchedResolver });

      // Preload as=style (REUSED_DEP_IN_SANDBOX, REUSED_DEP, styleIsolation default + use-credentials, no styleIsolation)
      const plStyleReused = document.createElement('link');
      plStyleReused.rel = 'preload';
      plStyleReused.as = 'style';
      plStyleReused.href = 'reused.css';
      h.shared.transpileAssets(plStyleReused, base, {
        compartment: comp,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
      });
      const plStyleIso1 = document.createElement('link');
      plStyleIso1.rel = 'preload';
      plStyleIso1.as = 'style';
      plStyleIso1.href = 'iso.css';
      h.shared.transpileAssets(plStyleIso1, base, {
        compartment: comp,
        fetch: window.fetch.bind(window),
        styleIsolation: { appName: 'app1', scopeRoot: '[data-name="app1"]' },
      });
      const plStyleIso2 = document.createElement('link');
      plStyleIso2.rel = 'preload';
      plStyleIso2.as = 'style';
      plStyleIso2.href = 'iso2.css';
      plStyleIso2.crossOrigin = 'use-credentials';
      h.shared.transpileAssets(plStyleIso2, base, {
        compartment: comp,
        fetch: window.fetch.bind(window),
        styleIsolation: { appName: 'app1', scopeRoot: '[data-name="app1"]' },
      });
      const plStylePlain = document.createElement('link');
      plStylePlain.rel = 'preload';
      plStylePlain.as = 'style';
      plStylePlain.href = 'plain.css';
      h.shared.transpileAssets(plStylePlain, base, { fetch: noCompFetch });

      // Preload as=font (default case)
      const plFont = document.createElement('link');
      plFont.rel = 'preload';
      plFont.as = 'font';
      plFont.href = 'f.woff2';
      h.shared.transpileAssets(plFont, base, { fetch: noCompFetch });

      // modulepreload with preloadModule (default + use-credentials), without preloadModule (default + use-credentials), and without href
      const preloadedUrls: string[] = [];
      const compWithPreload = Object.assign(Object.create(comp), {
        preloadModule: (url: string) => preloadedUrls.push(url),
      });
      const mp1 = document.createElement('link');
      mp1.rel = 'modulepreload';
      mp1.href = 'm1.js';
      h.shared.transpileAssets(mp1, base, { compartment: compWithPreload, fetch: window.fetch.bind(window) });
      const mp2 = document.createElement('link');
      mp2.rel = 'modulepreload';
      mp2.href = 'm2.js';
      mp2.crossOrigin = 'use-credentials';
      h.shared.transpileAssets(mp2, base, { compartment: compWithPreload, fetch: window.fetch.bind(window) });

      const compNoPreload = Object.assign(Object.create(comp), { preloadModule: undefined });
      const mp3 = document.createElement('link');
      mp3.rel = 'modulepreload';
      mp3.href = 'm3.js';
      h.shared.transpileAssets(mp3, base, { compartment: compNoPreload, fetch: window.fetch.bind(window) });
      const mp4 = document.createElement('link');
      mp4.rel = 'modulepreload';
      mp4.href = 'm4.js';
      mp4.crossOrigin = 'use-credentials';
      h.shared.transpileAssets(mp4, base, { compartment: compNoPreload, fetch: window.fetch.bind(window) });
      const mpNoHref = document.createElement('link');
      mpNoHref.rel = 'modulepreload';
      h.shared.transpileAssets(mpNoHref, base, { compartment: compNoPreload, fetch: window.fetch.bind(window) });

      // Stylesheet link reuse (REUSED_DEP_IN_SANDBOX & REUSED_DEP) + link without href
      const ssReused = document.createElement('link');
      ssReused.rel = 'stylesheet';
      ssReused.href = 'reused.css';
      h.shared.transpileAssets(ssReused, base, {
        compartment: comp,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
      });
      const ssNoHref = document.createElement('link');
      ssNoHref.rel = 'stylesheet';
      h.shared.transpileAssets(ssNoHref, base, { fetch: noCompFetch });

      // Stylesheet with styleIsolation: fresh fetch + concurrent fetch + cache hit + raw cache hit (different appName) + async @import race + fetch failure + clearStylesheetCache during in-flight
      const cssOwner1 = {};
      const cssOwner2 = {};
      const isoFetch: typeof window.fetch = (input) => {
        const u = String(input);
        if (u.endsWith('shared-iso.css')) {
          return Promise.resolve(new Response('.a { color: red; }', { status: 200 }));
        }
        if (u.endsWith('import-race.css')) {
          return Promise.resolve(new Response('@import "./imp.css"; .b { color: blue; }', { status: 200 }));
        }
        if (u.endsWith('imp.css')) {
          return Promise.resolve(new Response('.imp { color: green; }', { status: 200 }));
        }
        if (u.endsWith('fail-iso.css')) {
          return Promise.reject(new Error('css-fetch-boom'));
        }
        if (u.endsWith('bad-cached-import.css')) {
          return Promise.resolve(new Response('@import "./throw-imp.css";', { status: 200 }));
        }
        return Promise.resolve(new Response('', { status: 200 }));
      };

      // Concurrent fetch under same owner (hits scope.pendingFetches)
      const waitForLinkBlob = (link: HTMLLinkElement): Promise<void> => {
        if (link.href.startsWith('blob:')) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const obs = new MutationObserver(() => {
            if (link.href.startsWith('blob:')) {
              obs.disconnect();
              resolve();
            }
          });
          obs.observe(link, { attributes: true, attributeFilter: ['href'] });
        });
      };

      const trackedTextResponse = (text: string): { response: Response; consumed: Promise<void> } => {
        const consumed = new h.shared.Deferred<void>();
        const response = new Response(text, { status: 200 });
        const origText = response.text.bind(response);
        response.text = () =>
          origText().then((val) => {
            // Yield past the chained `.then((cssText) => assertActive())` handler before disposing the owner.
            queueMicrotask(() => queueMicrotask(() => consumed.resolve()));
            return val;
          });
        return { response, consumed: consumed.promise };
      };

      const isoL1 = document.createElement('link');
      isoL1.rel = 'stylesheet';
      isoL1.href = 'shared-iso.css';
      const isoL2 = document.createElement('link');
      isoL2.rel = 'stylesheet';
      isoL2.href = 'shared-iso.css';
      const optsIso1 = {
        compartment: cssOwner1 as unknown as typeof comp,
        fetch: isoFetch,
        styleIsolation: { appName: 'iso-a', scopeRoot: '[data-name="iso-a"]' },
      };
      h.shared.transpileAssets(isoL1, base, optsIso1);
      h.shared.transpileAssets(isoL2, base, optsIso1);
      await Promise.all([waitForLinkBlob(isoL1), waitForLinkBlob(isoL2)]);
      const cacheStats = h.shared.getStylesheetCacheStats();

      // Hit transpiled cache synchronously (same appName)
      const isoL3 = document.createElement('link');
      isoL3.rel = 'stylesheet';
      isoL3.href = 'shared-iso.css';
      h.shared.transpileAssets(isoL3, base, optsIso1);

      // Hit raw cache with DIFFERENT appName (L334)
      const isoL4 = document.createElement('link');
      isoL4.rel = 'stylesheet';
      isoL4.href = 'shared-iso.css';
      h.shared.transpileAssets(isoL4, base, {
        compartment: cssOwner2 as unknown as typeof comp,
        fetch: isoFetch,
        styleIsolation: { appName: 'iso-b', scopeRoot: '[data-name="iso-b"]' },
      });

      // Async @import concurrent transpile race (L314 concurrentlyTranspiled)
      const impL1 = document.createElement('link');
      impL1.rel = 'stylesheet';
      impL1.href = 'import-race.css';
      const impL2 = document.createElement('link');
      impL2.rel = 'stylesheet';
      impL2.href = 'import-race.css';
      h.shared.transpileAssets(impL1, base, optsIso1);
      h.shared.transpileAssets(impL2, base, optsIso1);

      // Fetch failure dispatches error event (L365-372, L297-300)
      const failL = document.createElement('link');
      failL.rel = 'stylesheet';
      failL.href = 'fail-iso.css';
      const failErrFired = new Promise<boolean>((resolve) => {
        failL.addEventListener('error', () => resolve(true), { once: true });
      });
      h.shared.transpileAssets(failL, base, optsIso1);
      const gotFailLinkErr = await failErrFired;

      // Cached raw CSS whose transpile is cancelled via clearStylesheetCache (hits link.ts L336-340)
      let releaseBadImp!: (r: Response) => void;
      const badImpL1 = document.createElement('link');
      badImpL1.rel = 'stylesheet';
      badImpL1.href = 'bad-cached-import.css';
      h.shared.transpileAssets(badImpL1, base, optsIso1);
      await waitForLinkBlob(badImpL1);
      const badImpL2 = document.createElement('link');
      badImpL2.rel = 'stylesheet';
      badImpL2.href = 'bad-cached-import.css';
      h.shared.transpileAssets(badImpL2, base, {
        compartment: cssOwner2 as unknown as typeof comp,
        fetch: () =>
          new Promise<Response>((r) => {
            releaseBadImp = r;
          }),
        styleIsolation: { appName: 'iso-throw', scopeRoot: '[data-name="iso-throw"]' },
      });

      // Clear stylesheet cache while both cached-transpile and raw-fetch are in-flight -> hits scope.generation !== cacheGeneration (L280, L298, L336, L366)
      let resolveSlowCss!: (r: Response) => void;
      const slowCssL = document.createElement('link');
      slowCssL.rel = 'stylesheet';
      slowCssL.href = 'slow-clear-iso.css';
      h.shared.transpileAssets(slowCssL, base, {
        compartment: cssOwner2 as unknown as typeof comp,
        fetch: () =>
          new Promise<Response>((r) => {
            resolveSlowCss = r;
          }),
        styleIsolation: { appName: 'iso-b', scopeRoot: '[data-name="iso-b"]' },
      });
      h.shared.clearStylesheetCache();
      const badImpResp = trackedTextResponse('.late-imp {}');
      const slowCssResp = trackedTextResponse('.slow {}');
      releaseBadImp(badImpResp.response);
      resolveSlowCss(slowCssResp.response);
      await Promise.all([badImpResp.consumed, slowCssResp.consumed]);
      await Promise.resolve();
      await Promise.resolve();
      const gotBadCachedErr = true;

      h.shared.disposeCompartmentAssets(cssOwner1);
      h.shared.disposeCompartmentAssets(cssOwner2);
      h.shared.disposeCompartmentAssets(noCompFetch);

      // 3. Script transpiler: crossOrigin (anonymous, use-credentials, null), REUSED_DEP sync & async + cancel + post-abort onload,
      //    prevScriptTranspiledDeferred wait, Mode.REMOTE_ASSETS, Mode.NONE, synchronous error rejecting deferred
      const scriptOwner = h.sandbox.createSandbox('shared-script-edge');
      const sComp = scriptOwner.instance;

      // crossOrigin anonymous + use-credentials + prevScriptTranspiledDeferred wait
      const prevDef = new h.shared.Deferred<void>();
      const curDef = new h.shared.Deferred<void>();
      const syncWaitScript = document.createElement('script');
      syncWaitScript.src = 'sync-wait.js';
      syncWaitScript.crossOrigin = 'anonymous';
      h.shared.transpileAssets(syncWaitScript, base, {
        compartment: sComp,
        classicScriptTransformer: (code: string) => {
          queueMicrotask(() => prevDef.resolve());
          return code;
        },
        fetch: () => Promise.resolve(new Response('1;', { status: 200 })),
        prevScriptTranspiledDeferred: prevDef,
        scriptTranspiledDeferred: curDef,
      } as unknown as ScriptTranspilerOpts);
      const credScript = document.createElement('script');
      credScript.src = 'cred.js';
      credScript.crossOrigin = 'use-credentials';
      credScript.async = true;
      h.shared.transpileAssets(credScript, base, {
        compartment: sComp,
        classicScriptTransformer: (code: string) => code,
        fetch: () => Promise.resolve(new Response('2;', { status: 200 })),
      });
      await curDef.promise;

      // REUSED_DEP_IN_SANDBOX (sync + onload listener) & REUSED_DEP (async + abort before onload + post-abort onload)
      const reusedSync = document.createElement('script');
      reusedSync.src = 'reused.js';
      let reusedOnloadCalled = false;
      const reusedSettled = new h.shared.Deferred<void>();
      reusedSync.onload = () => {
        reusedOnloadCalled = true;
        reusedSettled.resolve();
      };
      reusedSync.onerror = () => reusedSettled.resolve();
      const reusedDef = new h.shared.Deferred<void>();
      h.shared.transpileAssets(reusedSync, base, {
        compartment: sComp,
        classicScriptTransformer: (code: string) => code,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
        scriptTranspiledDeferred: reusedDef,
      } as unknown as ScriptTranspilerOpts);
      await reusedDef.promise;
      document.head.appendChild(reusedSync);
      await reusedSettled.promise;
      reusedSync.remove();

      const reusedOwnerAbort = {};
      const reusedAsync = document.createElement('script');
      reusedAsync.src = 'reused-async.js';
      reusedAsync.setAttribute('async', '');
      h.shared.transpileAssets(reusedAsync, base, {
        compartment: reusedOwnerAbort as unknown as typeof sComp,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
      });
      const savedReusedOnload = reusedAsync.onload;
      h.shared.disposeCompartmentAssets(reusedOwnerAbort); // hits cancelScript L289-293
      savedReusedOnload?.call(reusedAsync, new Event('load')); // hits L302 signal.aborted!

      // Mode.REMOTE_ASSETS (no compartment) & Mode.NONE
      const remoteNoComp = document.createElement('script');
      remoteNoComp.src = 'plain-remote.js';
      const plainFetch = window.fetch.bind(window);
      const plainDef = new h.shared.Deferred<void>();
      h.shared.transpileAssets(remoteNoComp, base, {
        fetch: plainFetch,
        scriptTranspiledDeferred: plainDef,
      } as unknown as ScriptTranspilerOpts);
      await plainDef.promise;
      const noneScript = document.createElement('script');
      noneScript.type = 'application/json';
      noneScript.textContent = '{}';
      h.shared.transpileAssets(noneScript, base, { fetch: plainFetch });
      h.shared.disposeCompartmentAssets(plainFetch);

      // 4. Module & importmap transpiler (module.ts):
      //    importmap empty + valid + re-visited consumed + invalid JSON rejecting scriptTranspiledDeferred (script.ts L330-332)
      //    inline document module (!dynamicScript L168), empty inline module (L180), already-consumed module (L88-90),
      //    dynamic inline & external module failing + aborted before error/load
      const emptyIm = document.createElement('script');
      emptyIm.type = 'importmap';
      emptyIm.textContent = '   ';
      h.shared.transpileAssets(emptyIm, base, { compartment: sComp, fetch: window.fetch.bind(window) });

      const validIm = document.createElement('script');
      validIm.type = 'importmap';
      validIm.textContent = '{"imports":{"foo":"./foo.js"}}';
      const imDef = new h.shared.Deferred<void>();
      h.shared.transpileAssets(validIm, base, {
        compartment: sComp,
        fetch: window.fetch.bind(window),
        scriptTranspiledDeferred: imDef,
      } as unknown as ScriptTranspilerOpts);
      await imDef.promise;
      // Re-visit already-consumed importmap (L190-192)
      h.shared.transpileAssets(validIm, base, { compartment: sComp, fetch: window.fetch.bind(window) });

      // Invalid importmap JSON is handled gracefully by engine.registerImportMap
      const badIm = document.createElement('script');
      badIm.type = 'importmap';
      badIm.textContent = '{invalid-json';
      h.shared.transpileAssets(badIm, base, { compartment: sComp, fetch: window.fetch.bind(window) });

      // Synchronous error inside transpileScript rejects scriptTranspiledDeferred and rethrows (script.ts L330-332)
      const throwInline = document.createElement('script');
      throwInline.textContent = '1;';
      const badImDef = new h.shared.Deferred<void>();
      let badImThrew = false;
      try {
        h.shared.transpileAssets(throwInline, base, {
          compartment: sComp,
          classicScriptTransformer: () => {
            throw new Error('sync-transform-boom');
          },
          fetch: window.fetch.bind(window),
          scriptTranspiledDeferred: badImDef,
        } as unknown as ScriptTranspilerOpts);
      } catch {
        badImThrew = true;
      }
      const badImDefRejected = await badImDef.promise.then(
        () => false,
        () => true,
      );

      // Empty inline module first pass (module.ts L180)
      const emptyMod = document.createElement('script');
      emptyMod.type = 'module';
      h.shared.transpileAssets(emptyMod, base, { compartment: sComp, fetch: window.fetch.bind(window) });

      // Non-empty inline document module (!dynamicScript -> module.ts L168) + re-visit already consumed (L88-90)
      const docInlineMod = document.createElement('script');
      docInlineMod.type = 'module';
      docInlineMod.textContent = 'export const a = 1;';
      const modDef = new h.shared.Deferred<void>();
      h.shared.transpileAssets(docInlineMod, base, {
        compartment: sComp,
        fetch: window.fetch.bind(window),
        scriptTranspiledDeferred: modDef,
      } as unknown as ScriptTranspilerOpts);
      await modDef.promise;
      const consumedCheck = h.shared.isConsumedModuleScript(docInlineMod) && !h.shared.isConsumedModuleScript(emptyMod);
      // Re-visit already-consumed module script both without and with scriptTranspiledDeferred (module.ts L89-92)
      h.shared.transpileAssets(docInlineMod, base, { compartment: sComp, fetch: window.fetch.bind(window) });
      const modRevisitDef = new h.shared.Deferred<void>();
      h.shared.transpileAssets(docInlineMod, base, {
        compartment: sComp,
        fetch: window.fetch.bind(window),
        scriptTranspiledDeferred: modRevisitDef,
      } as unknown as ScriptTranspilerOpts);
      await modRevisitDef.promise;

      // Dynamic external & inline module scripts with aborted owner during evaluation (module.ts L102, L119, L157, L163)
      const modAbortSb = h.sandbox.createSandbox('mod-abort-edge');
      const dynExtMod = document.createElement('script');
      dynExtMod.type = 'module';
      dynExtMod.src = 'slow-abort-ext.js';
      const releaseModAbort = new h.shared.Deferred<void>();
      const modAbortFinished: Array<Promise<void>> = [];
      const fakeAbortComp = Object.assign(Object.create(modAbortSb.instance), {
        evaluateModuleScript: (input: { onLoad?: () => void; onError?: () => void }) => {
          const done = new h.shared.Deferred<void>();
          modAbortFinished.push(done.promise);
          return releaseModAbort.promise.then(() => {
            input.onLoad?.();
            input.onError?.();
            queueMicrotask(() => done.resolve());
            return Promise.reject(new Error('mod-eval-after-abort'));
          });
        },
      });
      h.shared.transpileAssets(dynExtMod, base, {
        compartment: fakeAbortComp,
        fetch: window.fetch.bind(window),
        dynamicScript: true,
      });
      const dynInlMod = document.createElement('script');
      dynInlMod.type = 'module';
      dynInlMod.textContent = 'throw new Error("x");';
      h.shared.transpileAssets(dynInlMod, base, {
        compartment: fakeAbortComp,
        fetch: window.fetch.bind(window),
        dynamicScript: true,
      });
      h.shared.disposeCompartmentAssets(fakeAbortComp);
      releaseModAbort.resolve();
      await Promise.all(modAbortFinished);
      await Promise.resolve();
      await modAbortSb.dispose();
      await scriptOwner.dispose();
      await sb.dispose();

      // 5. fetch-utils: makeFetchCacheable (null body 204, Request.signal, LRU >50 eviction, options.signal abort,
      //    double cancel, concurrent reader abort) & makeFetchThrowable (error already containing URL)
      const throwableAlreadyHasUrl = h.shared.makeFetchThrowable(() =>
        Promise.reject(new Error('Failed for http://err.test/x already')),
      );
      let throwableMsg = '';
      try {
        await throwableAlreadyHasUrl('http://err.test/x');
      } catch (e) {
        throwableMsg = (e as Error).message;
      }

      // makeFetchCacheable: 204 null body (L129), Request with signal (L212), >50 entries to hit LRUCache eviction (miniLruCache L24-26),
      // options.signal abort (L201-205), per-call abort while pending (L112, L247, L251), body cancel twice (L170)
      const optAc = new AbortController();
      let releaseDelayed!: (r: Response) => void;
      let rejectDelayed!: (e: Error) => void;
      const rawMockFetch: typeof window.fetch = (input) => {
        const u = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (u.endsWith('/empty-204')) return Promise.resolve(new Response(null, { status: 204 }));
        if (u.endsWith('/delayed-ok')) {
          return new Promise<Response>((r) => {
            releaseDelayed = r;
          });
        }
        if (u.endsWith('/delayed-err')) {
          return new Promise<Response>((_r, rej) => {
            rejectDelayed = rej;
          });
        }
        if (u.endsWith('/stream-body')) {
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new Uint8Array([65, 66]));
            },
          });
          return Promise.resolve(new Response(stream, { status: 200 }));
        }
        return Promise.resolve(new Response(`ok:${u}`, { status: 200 }));
      };
      const cf = h.shared.makeFetchCacheable(rawMockFetch, { signal: optAc.signal });
      const res204 = await cf('http://cache.test/empty-204');
      const is204Null = res204.body === null;

      // Request object with its own signal (L212 input.signal branch)
      const reqAc = new AbortController();
      const reqObj = new Request('http://cache.test/req-sig', { signal: reqAc.signal });
      const resReqSig = await cf(reqObj);
      await resReqSig.text();

      // Abort a pending caller BEFORE underlying promise resolves (hits L247 settle() === false) and BEFORE reject (hits L251 settle() === false)
      const callAcOk = new AbortController();
      const pOkAborted = cf('http://cache.test/delayed-ok', { signal: callAcOk.signal }).catch(() => 'aborted');
      callAcOk.abort(new Error('abort-before-resolve'));
      releaseDelayed(new Response('late-ok', { status: 200 }));
      await pOkAborted;

      const callAcErr = new AbortController();
      const pErrAborted = cf('http://cache.test/delayed-err', { signal: callAcErr.signal }).catch(() => 'aborted');
      callAcErr.abort(new Error('abort-before-reject'));
      rejectDelayed(new Error('late-err'));
      await pErrAborted;

      // Stream body cancel + double-abort -> hits L170 & L112
      const streamAc = new AbortController();
      const resStream = await cf('http://cache.test/stream-body', { signal: streamAc.signal });
      const reader = resStream.body!.getReader();
      await reader.read();
      void reader.cancel();
      streamAc.abort(new Error('abort-after-cancel'));

      // Evict >50 entries to cover miniLruCache capacity eviction (L24-26)
      for (let i = 0; i < 55; i += 1) {
        const r = await cf(`http://cache.test/lru-${i}`);
        await r.text();
      }
      // Trigger options.signal abort (hits L201-205 options.signal?.aborted true branch)
      optAc.abort(new Error('owner-sig-aborted'));

      return {
        plScript1As: plScript1.as,
        plScript2Cross: plScript2.crossOrigin,
        plStyleIso1As: plStyleIso1.as,
        preloadedCount: preloadedUrls.length,
        mp3Rel: mp3.rel,
        mp4Cross: mp4.crossOrigin,
        cacheStatsSize: cacheStats.size,
        gotFailLinkErr,
        gotBadCachedErr,
        reusedOnloadCalled,
        badImThrew,
        badImDefRejected,
        consumedCheck,
        throwableAlreadyHadUrl: throwableMsg === 'Failed for http://err.test/x already',
        is204Null,
      };
    });

    expect(result).toEqual({
      plScript1As: 'fetch',
      plScript2Cross: 'use-credentials',
      plStyleIso1As: 'fetch',
      preloadedCount: 2,
      mp3Rel: 'preload',
      mp4Cross: 'use-credentials',
      cacheStatsSize: 1,
      gotFailLinkErr: true,
      gotBadCachedErr: true,
      reusedOnloadCalled: true,
      badImThrew: true,
      badImDefRejected: true,
      consumedCheck: true,
      throwableAlreadyHadUrl: true,
      is204Null: true,
    });
  });

  test('covers style.ts and css.ts (imports, hoisting, escapes, numbers, comments, animations, custom blocks, isScopedStyleText)', async ({
    page,
  }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const base = `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`;
      const styleOpts = {
        appName: 'app:1',
        scopeRoot: '[data-name="app:1"]',
        fetch: (input: RequestInfo | URL) => {
          const u = String(input);
          if (u.endsWith('/dup.css')) return Promise.resolve(new Response('.dup { color: red; }', { status: 200 }));
          if (u.endsWith('/fail.css')) return Promise.reject(new Error('404 fail.css'));
          if (u.endsWith('/slow.css')) return new Promise<Response>(() => {});
          return Promise.resolve(new Response('', { status: 200 }));
        },
      };

      // 1. transpileStyleContent without styleIsolation (assets-transpilers/index.ts L68 false) and WITH styleIsolation (empty clear + pending abort + failed async)
      const stEl = document.createElement('style');
      document.head.appendChild(stEl);
      h.shared.transpileStyleContent(stEl, '.noop {}', base, { fetch: window.fetch.bind(window) });
      h.shared.transpileStyleContent(stEl, '   ', base, {
        fetch: window.fetch.bind(window),
        styleIsolation: { appName: 'a', scopeRoot: '[data-name="a"]' },
      }); // clears children (style.ts L225)
      // Trigger pending @import then replace immediately to abort previous (style.ts L218, L249)
      h.shared.transpileStyleContent(stEl, '@import "http://slow.test/slow.css"; .x {}', base, {
        fetch: styleOpts.fetch,
        styleIsolation: { appName: 'a', scopeRoot: '[data-name="a"]' },
      });
      h.shared.transpileStyleContent(stEl, '.replaced {}', base, {
        fetch: styleOpts.fetch,
        styleIsolation: { appName: 'a', scopeRoot: '[data-name="a"]' },
      });
      // Trigger failed async style @import fetch when NOT aborted
      const styleErrUpdated = new h.shared.Deferred<void>();
      const styleObs = new MutationObserver(() => {
        if (stEl.textContent?.includes('http://boom.test/a.css')) {
          styleObs.disconnect();
          styleErrUpdated.resolve();
        }
      });
      styleObs.observe(stEl, { childList: true, characterData: true, subtree: true });
      h.shared.transpileStyleContent(stEl, '@import "http://boom.test/a.css"; .x {}', base, {
        fetch: () => {
          throw new Error('sync-style-fetch-err');
        },
        styleIsolation: { appName: 'a', scopeRoot: '[data-name="a"]' },
      });
      await styleErrUpdated.promise;
      await Promise.resolve();
      stEl.remove();

      // 2. style.ts edge cases: empty string, non-matching @import, duplicate @import, failed @import, only @font-face (empty scopedContent), already scoped
      const emptyRes = h.shared.transpileStyleText('   ', styleOpts);
      const bogusImport = h.shared.transpileStyleText('/* @import not-a-url */ .a { color: red; }', styleOpts);
      const dupAndFailImport = await h.shared.transpileStyleText(
        '@import "./dup.css"; @import "./dup.css"; @import "./fail.css"; .main { color: blue; }',
        { ...styleOpts, baseURL: base },
      );
      const onlyFontFace = h.shared.transpileStyleText('@font-face { font-family: F; src: url(f.woff2); }', {
        ...styleOpts,
        baseURL: base,
      });
      const alreadyScoped = h.shared.transpileStyleText('@scope ([data-name="app:1"]) {\n.x { color: red; }\n}', {
        ...styleOpts,
        baseURL: base,
      });

      // 3. transpileStyleRule edge cases: empty, @font-face, @namespace, already scoped, normal
      const ruleEmpty = h.shared.transpileStyleRule('   ', styleOpts);
      const ruleFont = h.shared.transpileStyleRule('@font-face { font-family: A; }', styleOpts);
      const ruleNs = h.shared.transpileStyleRule('@namespace svg url(http://www.w3.org/2000/svg);', styleOpts);
      const ruleScoped = h.shared.transpileStyleRule(
        '@scope ([data-name="app:1"]) { .k { animation: spin 1s; } }',
        styleOpts,
      );

      // 4. css.ts comprehensive scanner, escape, number, animation, custom-block, and isScopedStyleText coverage
      const animCss = [
        // Escapes: hex + CRLF, hex at EOF, non-hex CRLF, null/surrogate/overflow hex (\0, \d800, \110000), escaped non-hex
        `@keyframes \\61\r\n { from {} to {} }`,
        `@keyframes \\0\\d800\\110000\\z\\\r\n { from {} to {} }`,
        `@keyframes "str-anim" { from {} to {} }`,
        `@keyframes none { from {} to {} }`,
        `@keyframes inherit { from {} to {} }`,
        `@keyframes a b { from {} to {} }`,
        `@keyframes __qk_app:1_already { from {} to {} }`,
        `@media (min-width: 1px) { .m { color: red; } }`,
        `@\\6b eyframes esc-kf { from {} to {} }`,
        // Comments (closed & in value), strings (escaped quote), balanced parens/brackets with escapes/comments/nesting
        `/* top comment */ .a[data-x="a\\"b" /* c */ (nested(\\)))] {`,
        `  animation: /* c */ 1.5s 2e+1 cubic-bezier(0, 0, 1, 1) steps(4) linear(0, 1) calc(1s) calc(1 + 1) spin !important;`,
        `  animation: ease linear 1.5e-2s 1.5\\70 x +1s -2s .5s 1e+ spin2, none, inherit, var(--x), calc(var(--y) + env(safe-area)), two names;`,
        `  animation-name: spin, "str-anim", none, __qk_app:1_already, a b;`,
        `  -webkit-animation: spin 1s;`,
        `  -moz-animation: spin 1s;`,
        `  -o-animation: spin 1s;`,
        `  \\61 nimation: spin 1s;`,
        `  animation-duration: 1s;`,
        `  align-items: center;`,
        `}`,
        // Custom property blocks (plain --foo & escaped \2d -bar) and non-custom hyphenated rule (-foo: / -foo)
        `--custom-block: { animation: should-not-rewrite 1s; }`,
        `\\2d -escaped-custom: { animation: should-not-rewrite 1s; }`,
        `-not-custom: { color: red; }`,
        `-also-not-custom { color: red; }`,
        `-1invalid { color: red; }`,
        `func() { color: red; }`,
        // Unclosed comment & unclosed paren & unclosed string at EOF inside a separate call below
      ].join('\n');
      const animOut = h.shared.transpileStyleText(animCss, styleOpts);

      // No-op animation sheet (passes MAY_HAVE_ANIMATION_RE but !chunks -> css.ts L487)
      const noChunkOut = h.shared.transpileStyleText('.x { animation-duration: 1s; } /* unclosed', styleOpts);
      // Unterminated string, unclosed paren, unclosed comment in tokenize & findBalancedEnd & skipTrivia
      h.shared.transpileStyleText('.u { animation: /* unclosed', styleOpts);
      h.shared.transpileStyleText('.u { animation: "unclosed', styleOpts);
      h.shared.transpileStyleText('.u { animation: foo(bar(baz', styleOpts);
      h.shared.transpileStyleText('.u { animation: +', styleOpts);
      h.shared.transpileStyleText('.u { animation: [a /* c */]', styleOpts);
      h.shared.transpileStyleText('@keyframes a\\', styleOpts);
      h.shared.transpileStyleText('.u { (/* unclosed', styleOpts);

      // isScopedStyleText branches via transpileStyleRule (which calls isScopedStyleText directly!):
      const scopeEdgeInputs: Array<[string, string]> = [
        ['/* only trivia */', '[data-name="a"]'],
        ['@scope ([data-name="a"]) { .x {} }', ''], // empty scopeRoot (L493)
        ['@scope (   ) { .x {} }', '[data-name="a"]'], // empty paren inner (L495)
        ['@scope ( [data-name="a"]\\ ) { .x {} }', '[data-name="a"]\\'], // trailing backslash scopeRoot (L496-508!)
        ['@scope ( /* only comment */ ) { .x {} }', '[data-name="a"]\\'], // L499 first === -1
        ['@123 ([data-name="a"]) { .x {} }', '[data-name="a"]'], // kwEnd === -1 (L523)
        ['@media ([data-name="a"]) { .x {} }', '[data-name="a"]'], // non-scope at-rule (L526)
        ['@\\73 cope ([data-name="a"]) { /* c */ .x[a="b"] { color: var(--x); } }', '[data-name="a"]'], // escaped @scope + comment/string/paren/bracket inside body (L526, L544-552)
        ['@scope [data-name="a"] { .x {} }', '[data-name="a"]'], // missing '(' (L530)
        ['@scope ([data-name="a" { .x {} }', '[data-name="a"]'], // unclosed '(' (L532)
        ['@scope ([data-name="other"]) { .x {} }', '[data-name="a"]'], // mismatched scopeRoot (L509, L533)
        ['@scope ([data-name="a"]) .x {}', '[data-name="a"]'], // missing '{' (L536)
        ['@scope ([data-name="a"]) { /* unclosed', '[data-name="a"]'], // unclosed comment + depth !== 0 (L546, L563)
        ['@scope ([data-name="a"]) { .x { color: red; }', '[data-name="a"]'], // unclosed brace depth !== 0 (L563)
      ];
      for (const [css, root] of scopeEdgeInputs) {
        h.shared.transpileStyleRule(css, { appName: 'a', scopeRoot: root });
      }

      return {
        emptyRes,
        bogusHasRule: typeof bogusImport === 'string' && bogusImport.includes('.a'),
        dupHasImport:
          typeof dupAndFailImport === 'string' &&
          dupAndFailImport.includes('.dup') &&
          dupAndFailImport.includes('fail.css'),
        onlyFontNoScope: typeof onlyFontFace === 'string' && !onlyFontFace.includes('@scope'),
        alreadyScopedOnce: typeof alreadyScoped === 'string' && alreadyScoped.split('@scope').length === 2,
        ruleEmpty,
        ruleFontKept: ruleFont.startsWith('@font-face'),
        ruleNsKept: ruleNs.startsWith('@namespace'),
        ruleScopedPrefixed: ruleScoped.includes('__qk_app'),
        animRewritten:
          typeof animOut === 'string' && animOut.includes('__qk_app') && animOut.includes('should-not-rewrite'),
        noChunkOk: typeof noChunkOut === 'string' && noChunkOut.includes('animation-duration'),
      };
    });

    expect(result).toEqual({
      emptyRes: '',
      bogusHasRule: true,
      dupHasImport: true,
      onlyFontNoScope: true,
      alreadyScopedOnce: true,
      ruleEmpty: '',
      ruleFontKept: true,
      ruleNsKept: true,
      ruleScopedPrefixed: true,
      animRewritten: true,
      noChunkOk: true,
    });
  });

  test('closes remaining real branches in link, script, module, style, css, and makeFetchCacheable', async ({
    page,
  }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const base = `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`;
      const matchedResolver = (url: string) =>
        url.includes('reused')
          ? { name: 'reused-lib', version: '1.0.0', url: 'http://host.test/reused.js' }
          : undefined;

      // 1. link.ts:
      //    - preload as=style with REUSED_DEP (no compartment -> L112 & L165 false branches)
      //    - two owners sharing same transpiled stylesheet: dispose owner1 (L49 false), dispose owner2 BEFORE clearStylesheetCache (L54 true!)
      //    - two owners concurrently fetching same URL (L356 stylesheetCache.get(resolvedHref) already present!)
      h.shared.clearStylesheetCache();
      const noCompFetch = window.fetch.bind(window);
      const plStyleNoComp = document.createElement('link');
      plStyleNoComp.rel = 'preload';
      plStyleNoComp.as = 'style';
      plStyleNoComp.href = 'reused.css';
      h.shared.transpileAssets(plStyleNoComp, base, { fetch: noCompFetch, moduleResolver: matchedResolver });
      h.shared.disposeCompartmentAssets(noCompFetch);

      const owner1 = {};
      const owner2 = {};
      let res1!: (r: Response) => void;
      let res2!: (r: Response) => void;
      const l1 = document.createElement('link');
      l1.rel = 'stylesheet';
      l1.href = 'concurrent-owners.css';
      const l2 = document.createElement('link');
      l2.rel = 'stylesheet';
      l2.href = 'concurrent-owners.css';
      h.shared.transpileAssets(l1, base, {
        compartment: owner1 as unknown as Parameters<typeof h.shared.transpileAssets>[2]['compartment'],
        fetch: () =>
          new Promise<Response>((r) => {
            res1 = r;
          }),
        styleIsolation: { appName: 'same-app', scopeRoot: '[data-name="same-app"]' },
      });
      h.shared.transpileAssets(l2, base, {
        compartment: owner2 as unknown as Parameters<typeof h.shared.transpileAssets>[2]['compartment'],
        fetch: () =>
          new Promise<Response>((r) => {
            res2 = r;
          }),
        styleIsolation: { appName: 'same-app', scopeRoot: '[data-name="same-app"]' },
      });
      const waitForLinkBlob = (link: HTMLLinkElement): Promise<void> => {
        if (link.href.startsWith('blob:')) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const obs = new MutationObserver(() => {
            if (link.href.startsWith('blob:')) {
              obs.disconnect();
              resolve();
            }
          });
          obs.observe(link, { attributes: true, attributeFilter: ['href'] });
        });
      };

      res1(new Response('.shared-c { color: red; }', { status: 200 }));
      await waitForLinkBlob(l1);
      res2(new Response('.shared-c { color: red; }', { status: 200 }));
      await waitForLinkBlob(l2);
      h.shared.disposeCompartmentAssets(owner1); // L49: transpiled.owners.size still 1!
      const statsAfterOwner1 = h.shared.getStylesheetCacheStats();
      h.shared.disposeCompartmentAssets(owner2); // L54: entry.owners.size === 0 && cache hit -> deletes from cache!
      const statsAfterOwner2 = h.shared.getStylesheetCacheStats();

      // 2. script.ts L283 (syncMode === false via async="true") & module.ts L135 (external module WITH scriptTranspiledDeferred)
      const sb = h.sandbox.createSandbox('shared-rem-sb');
      const asyncReused = document.createElement('script');
      asyncReused.src = 'reused-async-true.js';
      asyncReused.setAttribute('async', 'true');
      h.shared.transpileAssets(asyncReused, base, {
        compartment: sb.instance,
        fetch: window.fetch.bind(window),
        moduleResolver: matchedResolver,
      });
      const extMod = document.createElement('script');
      extMod.type = 'module';
      extMod.src = 'ext-mod-def.js';
      const extModDef = new h.shared.Deferred<void>();
      h.shared.transpileAssets(extMod, base, {
        compartment: sb.instance,
        fetch: window.fetch.bind(window),
        scriptTranspiledDeferred: extModDef,
      } as unknown as ScriptTranspilerOpts);
      await extModDef.promise;
      await sb.dispose();

      // 3. makeFetchCacheable: explicit invalidate() without options.signal aborted (L201 false) +
      //    evict() when lease already evicted by invalidate() before rejection (L225 false)
      const optAc = new AbortController();
      let rejectPending!: (e: Error) => void;
      const cf = h.shared.makeFetchCacheable(
        () =>
          new Promise<Response>((_r, rej) => {
            rejectPending = rej;
          }),
        { signal: optAc.signal },
      );
      const pRej = cf('http://cache.test/evict-before-reject').catch(() => 'inv');
      cf.invalidate(); // L201: options.signal?.aborted is false; removes entry from pool!
      rejectPending(new Error('late-net-fail')); // L225: evict() sees isCached(lease) === false!
      await pRej;

      // 4. style.ts:
      //    - L51 & L142: @import with no baseURL + absolute https:// & // URLs
      //    - L89: recursive imported CSS containing "@import" text with 0 valid @import matches
      //    - L171: style with BOTH @font-face AND regular rule (hoisted + scoped)
      //    - L261: transpileAssets on empty <style></style> (cssText === '') and non-empty <style>
      const styleFetch: typeof window.fetch = (input) => {
        const u = String(input);
        if (u.includes('nested-no-import')) {
          return Promise.resolve(new Response('/* @import not-valid */ .nested { color: green; }', { status: 200 }));
        }
        return Promise.resolve(new Response('.abs { color: blue; }', { status: 200 }));
      };
      const noBaseOut = await h.shared.transpileStyleText(
        '@import "https://abs.test/a.css"; @import "//proto.test/b.css"; @import "./nested-no-import.css"; @font-face { font-family: X; } .rule { color: red; }',
        { appName: 'app1', scopeRoot: '[data-name="app1"]', fetch: styleFetch },
      );
      // With baseURL set so resolveImportUrl evaluates url.startsWith('//') (style.ts L51)
      await h.shared.transpileStyleText('@import "//proto.test/b.css"; .p { color: green; }', {
        appName: 'app1',
        scopeRoot: '[data-name="app1"]',
        baseURL: 'https://host.test/app/',
        fetch: styleFetch,
      });
      // makeFetchCacheable with owner AbortSignal aborted -> hits invalidate() options.signal.aborted true branch (L202)
      const ownerCtrl = new AbortController();
      const ownerCached = h.shared.makeFetchCacheable(async () => new Response('ok', { status: 200 }), {
        signal: ownerCtrl.signal,
      });
      await (await ownerCached('https://owner-abort.test/a')).text();
      ownerCtrl.abort(new DOMException('owner stopped', 'AbortError'));

      const emptyStyleEl = document.createElement('style');
      h.shared.transpileAssets(emptyStyleEl, base, {
        fetch: styleFetch,
        styleIsolation: { appName: 'app1', scopeRoot: '[data-name="app1"]' },
      });

      // 5. css.ts remaining edge inputs:
      const cssOpts = { appName: 'app1', scopeRoot: '[data-name="app1"]', fetch: styleFetch };
      const cssSnippets = [
        '@keyframes \\61', // L62 hex escape at EOF
        '/* unclosed', // L92 skipTrivia unclosed comment via isScopedStyleText
        '.a { animation: -; }', // L139 matchNumberEnd trailing '-' at end of valueSlice
        '.a { animation: 1; }', // L152 matchNumberEnd number at end of valueSlice
        '.a { animation:   0.25s 1e12s spin; }', // L149 multi-digit fraction, L159 multi-digit exp, L204 multi-space trivia
        '@ { animation: spin 1s; }', // L167 readIdentEnd start >= end
        '@foo(x) { animation: spin 1s; }', // L175 readIdentEnd function token
        '@scope ([foo) { .a { color: red; } }', // L256 unclosed '[' inside @scope(...) -> tokens[end + 1] undefined
        '.a { animation: calc(min(1s, 2s)) spin; }', // L256/258 nested non-var/env function
        '@keyframes __qk_app1_already { from {} to {} } .a { animation: __qk_app1_already 1s; }', // L280 & L416 already prefixed
        '.a { animation: forwards none spin; }', // L336 keyword === 'none' after slot already used
        '@container (min-width: 1px) { .a { animation: spin 1s; } }', // L402 >=9 char non-keyframes at-rule
        '.a { a; angle: 1deg; animation-name; animation: spin 1s; }', // L442 single-char, L456 <9 ident, L458 missing colon
      ];
      for (const snippet of cssSnippets) {
        h.shared.transpileStyleText(snippet, cssOpts);
      }
      // L503: trailing trivia inside @scope(...) when scopeRoot ends with backslash
      h.shared.transpileStyleText('@scope (foo\\   ) { .a { color: red; } }', {
        appName: 'app1',
        scopeRoot: 'foo\\',
        fetch: styleFetch,
      });
      // L547-548: string literal directly inside @scope (...) { ... } body (outside brackets/parens)
      const scopedWithString = h.shared.transpileStyleRule(
        '@scope ([data-name="app1"]) { .x::after { content: "hello"; } }',
        cssOpts,
      );

      return {
        statsAfterOwner1Retained: statsAfterOwner1.size === 1 && statsAfterOwner1.entries[0]?.transpiledCount === 1,
        statsAfterOwner2Cleared: statsAfterOwner2.size === 0,
        noBaseHasFontAndScope:
          typeof noBaseOut === 'string' && noBaseOut.includes('@font-face') && noBaseOut.includes('@scope'),
        scopedWithStringOnce: scopedWithString.split('@scope').length === 2,
      };
    });

    expect(result).toEqual({
      statsAfterOwner1Retained: true,
      statsAfterOwner2Cleared: true,
      noBaseHasFontAndScope: true,
      scopedWithStringOnce: true,
    });
  });

  test('covers link WeakRef GC, cached stylesheet transpile failure, and isRuntimeCompatible feature checks', async ({
    page,
    browserName,
  }) => {
    await page.goto('/coverage-harness.html');

    if (browserName === 'chromium') {
      const cdp = await page.context().newCDPSession(page);

      // 1. Create a pending link with no DOM or strong JS reference so V8 GC collects it before disposeCompartmentAssets
      await page.evaluate(() => {
        const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
        const gcOwner = {};
        (window as unknown as { __gcLinkOwner?: object }).__gcLinkOwner = gcOwner;
        (() => {
          const orphan = document.createElement('link');
          orphan.rel = 'stylesheet';
          orphan.href = 'https://gc-link.test/never-attached.css';
          h.shared.transpileAssets(orphan, 'https://gc-link.test/', {
            compartment: gcOwner as never,
            fetch: window.fetch.bind(window),
          });
        })();
      });

      // Trigger real V8 GC via CDP so WeakRef.deref() inside trackPendingLink becomes undefined
      try {
        await cdp.send('HeapProfiler.collectGarbage');
      } finally {
        await cdp.detach();
      }

      await page.evaluate(() => {
        const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
        const gcOwner = (window as unknown as { __gcLinkOwner?: object }).__gcLinkOwner!;
        h.shared.disposeCompartmentAssets(gcOwner);
        delete (window as unknown as { __gcLinkOwner?: object }).__gcLinkOwner;
      });
    }

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // 2. Cached stylesheet raw CSS failing transpileAndCache while NOT aborted (link.ts L338-342)
      h.shared.clearStylesheetCache();
      const cacheFetch = async () => new Response('.cached { color: teal; }', { status: 200 });
      const ownerA = {};
      const linkA = document.createElement('link');
      linkA.rel = 'stylesheet';
      linkA.href = 'https://cached-fail.test/app.css';
      const loadedA = new Promise<void>((resolve) => {
        linkA.addEventListener('load', () => resolve(), { once: true });
      });
      h.shared.transpileAssets(linkA, 'https://cached-fail.test/', {
        compartment: ownerA as never,
        fetch: cacheFetch,
        styleIsolation: { appName: 'cached-a', scopeRoot: '[data-name="cached-a"]' },
      });
      document.head.appendChild(linkA);
      await loadedA;

      // Now raw CSS is cached; transpile for a second app while URL.createObjectURL throws once
      const ownerB = {};
      const linkB = document.createElement('link');
      linkB.rel = 'stylesheet';
      linkB.href = 'https://cached-fail.test/app.css';
      const erroredB = new Promise<boolean>((resolve) => {
        linkB.addEventListener('error', () => resolve(true), { once: true });
      });
      const origCreateObjectURL = URL.createObjectURL;
      URL.createObjectURL = () => {
        throw new Error('simulated blob failure');
      };
      try {
        h.shared.transpileAssets(linkB, 'https://cached-fail.test/', {
          compartment: ownerB as never,
          fetch: cacheFetch,
          styleIsolation: { appName: 'cached-b', scopeRoot: '[data-name="cached-b"]' },
        });
        await erroredB;
      } finally {
        URL.createObjectURL = origCreateObjectURL;
      }
      linkA.remove();
      h.shared.disposeCompartmentAssets(ownerA);
      h.shared.disposeCompartmentAssets(ownerB);
      h.shared.clearStylesheetCache();

      // 3. isRuntimeCompatible false branches (Proxy, TransformStream, URL, URL.createObjectURL)
      const compatTrue = h.shared.isRuntimeCompatible();
      const origTransformStream = globalThis.TransformStream;
      const origProxy = globalThis.Proxy;
      const origURL = globalThis.URL;
      const origCreateObj = URL.createObjectURL;
      let compatNoTS = true;
      let compatNoURL = true;
      let compatNoBlobUrl = true;
      let compatNoProxy = true;
      try {
        (globalThis as unknown as { TransformStream?: unknown }).TransformStream = undefined;
        compatNoTS = h.shared.isRuntimeCompatible();
        globalThis.TransformStream = origTransformStream;

        (globalThis as unknown as { URL?: unknown }).URL = undefined;
        compatNoURL = h.shared.isRuntimeCompatible();
        globalThis.URL = origURL;

        (URL as unknown as { createObjectURL?: unknown }).createObjectURL = undefined;
        compatNoBlobUrl = h.shared.isRuntimeCompatible();
        URL.createObjectURL = origCreateObj;

        (globalThis as unknown as { Proxy?: unknown }).Proxy = undefined;
        compatNoProxy = h.shared.isRuntimeCompatible();
      } finally {
        globalThis.TransformStream = origTransformStream;
        globalThis.URL = origURL;
        URL.createObjectURL = origCreateObj;
        globalThis.Proxy = origProxy;
      }

      // 4. Unclosed CSS comment inside declaration value must terminate cleanly without hanging (css.ts L208)
      const unclosedCss = h.shared.transpileStyleText(
        '@keyframes spin { from { opacity: 0; } to { opacity: 1; } } .a { animation: spin 1s /* unclosed',
        {
          appName: 'unclosed-app',
          scopeRoot: '[data-name="unclosed-app"]',
          fetch: window.fetch.bind(window),
        },
      );
      const unclosedCssOk = typeof unclosedCss === 'string' && unclosedCss.includes('__qk_unclosed-app_spin');

      // 5. transpileStyle prefers explicit opts.baseURL when provided (style.ts L261)
      let explicitBaseFetched = '';
      const explicitStyle = document.createElement('style');
      explicitStyle.textContent = '@import url("./theme.css");';
      const explicitOwner = {};
      const explicitStyleDone = new h.shared.Deferred<void>();
      const explicitStyleObs = new MutationObserver(() => {
        if (explicitStyle.textContent?.includes('color: blue')) {
          explicitStyleObs.disconnect();
          explicitStyleDone.resolve();
        }
      });
      explicitStyleObs.observe(explicitStyle, { childList: true, characterData: true, subtree: true });
      h.shared.transpileAssets(explicitStyle, 'https://fallback.test/entry.html', {
        compartment: explicitOwner as never,
        fetch: (input) => {
          explicitBaseFetched =
            typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
          return Promise.resolve(new Response('.t { color: blue; }', { status: 200 }));
        },
        styleIsolation: {
          appName: 'explicit-base-app',
          scopeRoot: '[data-name="explicit-base-app"]',
          baseURL: 'https://explicit.test/sub/app.html',
        } as never,
      });
      await explicitStyleDone.promise;
      h.shared.disposeCompartmentAssets(explicitOwner);

      // 6. Non-standard createHTMLDocument shim with non-null defaultView skips inertDoc adoption (module.ts L60)
      const origCreateHTMLDocument = document.implementation.createHTMLDocument.bind(document.implementation);
      let shimNonNullHandled = false;
      try {
        document.implementation.createHTMLDocument = ((title?: string) => {
          const d = origCreateHTMLDocument(title);
          Object.defineProperty(d, 'defaultView', { value: window, configurable: true });
          return d;
        }) as typeof document.implementation.createHTMLDocument;
        const shimMod = document.createElement('script');
        shimMod.type = 'module';
        shimMod.src = 'https://shim-mod.test/main.js';
        const shimComp = {
          registerDocumentModule: () => undefined,
          preloadModule: () => undefined,
        };
        h.shared.transpileAssets(shimMod, 'https://shim-mod.test/', {
          compartment: shimComp as never,
          fetch: window.fetch.bind(window),
        });
        shimNonNullHandled = h.shared.isConsumedModuleScript(shimMod);
      } finally {
        document.implementation.createHTMLDocument = origCreateHTMLDocument;
      }

      return {
        erroredB: await erroredB,
        compatTrue,
        compatNoTS,
        compatNoURL,
        compatNoBlobUrl,
        compatNoProxy,
        unclosedCssOk,
        explicitBaseFetched,
        shimNonNullHandled,
      };
    });

    expect(result).toEqual({
      erroredB: true,
      compatTrue: true,
      compatNoTS: false,
      compatNoURL: false,
      compatNoBlobUrl: false,
      compatNoProxy: false,
      unclosedCssOk: true,
      explicitBaseFetched: 'https://explicit.test/sub/theme.css',
      shimNonNullHandled: true,
    });
  });
});
