import { expect, test } from '@playwright/test';
import { PORTS } from '../ports';
import {
  FIREFOX_ESM_LIMITATION,
  loadApp,
  loadAppWithDuplicateSharedCopy,
  loadAppWithPrecompiledHook,
  readHookMetrics,
  readMainRealmGlobal,
  remountApp,
  unmountApp,
} from './helpers';

const SUB_ESM_ORIGIN = `http://localhost:${PORTS['sub-esm']}`;
const PRELOADED_MODULE_PATH = '/modules/preloaded.js';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test.describe('esm sub app under sandbox', () => {
  test('mounts with its module graph resolved', async ({ page }) => {
    const status = await loadApp(page, 'sub-esm');
    expect(status).toBe('MOUNTED');

    await expect(page.getByTestId('esm-title')).toHaveText('esm mounted');
    // importedCount proves ./lib/counter.js executed inside the same sandboxed graph
    await expect(page.getByTestId('esm-counters')).toHaveText('mount:1,importedCount:1');
  });

  test('preserves real src and data-consumed on external module scripts without triggering native fetches', async ({
    page,
  }) => {
    const entryUrl = `${SUB_ESM_ORIGIN}/entry.js`;
    const entryRequests: Array<{ url: string; resourceType: string }> = [];
    page.on('request', (req) => {
      if (req.url().startsWith(entryUrl)) {
        entryRequests.push({ url: req.url(), resourceType: req.resourceType() });
      }
    });

    const status = await loadApp(page, 'sub-esm');
    expect(status).toBe('MOUNTED');

    const container = page.locator('#container-sub-esm');
    const entryScript = container.locator(`script[type="module"][entry][src="${entryUrl}"][data-consumed="true"]`);
    await expect(entryScript).toHaveCount(1);

    const domState = await entryScript.evaluate((node) => {
      const s = node as HTMLScriptElement;
      return {
        src: s.getAttribute('src'),
        dataSrc: s.dataset.src,
        dataEsm: s.dataset.esm,
        consumed: s.dataset.consumed,
        inDocumentScripts: Array.from(document.scripts).includes(s),
      };
    });
    expect(domState).toEqual({
      src: entryUrl,
      dataSrc: undefined,
      dataEsm: undefined,
      consumed: 'true',
      inDocumentScripts: true,
    });

    // Only the sandbox pipeline fetched entry.js — never the browser's native script loader.
    const initiators = await page.evaluate(
      (url) => performance.getEntriesByName(url).map((entry) => (entry as PerformanceResourceTiming).initiatorType),
      entryUrl,
    );
    expect(initiators).not.toContain('script');
    expect(entryRequests).toHaveLength(1);
    expect(entryRequests[0]?.resourceType).not.toBe('script');

    // Moving the element or mutating its src must stay permanently inert (`already started = true`).
    await entryScript.evaluate((node, url) => {
      const s = node as HTMLScriptElement;
      document.body.appendChild(s);
      s.setAttribute('src', `${url}?retrigger=1`);
    }, entryUrl);
    // Complete a same-origin round-trip so any erroneous async native script request would have been observed.
    await page.evaluate((url) => fetch(url).then((r) => r.text()), `${SUB_ESM_ORIGIN}/modules/counter.js`);

    expect(entryRequests).toHaveLength(1);
    expect(await readMainRealmGlobal(page, '__ESM_POLLUTION__')).toBeUndefined();
  });

  test('evaluates dynamically appended external and inline module scripts after sealing with load/error events', async ({
    page,
    request,
  }) => {
    const dynamicPath = '/modules/dynamic-module.js';
    const dynamicUrl = `${SUB_ESM_ORIGIN}${dynamicPath}`;
    await request.get(`${SUB_ESM_ORIGIN}/__e2e__/reset-request-count?path=${dynamicPath}`);

    const status = await loadApp(page, 'sub-esm');
    expect(status).toBe('MOUNTED');

    await page.getByTestId('esm-append-dynamic-module').click();

    await expect(page.getByTestId('esm-dynamic-module')).toHaveText('dynamic-esm-ok');
    await expect(page.getByTestId('esm-dynamic-load')).toHaveText(
      `loaded:${dynamicUrl}:true:none:sha384-fakeHashShouldNotTriggerNativeSri`,
    );
    await expect(page.getByTestId('esm-dynamic-error')).toHaveText('error-fired');
    await expect(page.getByTestId('esm-dynamic-inline')).toHaveText('inline-ok');
    await expect(page.getByTestId('esm-dynamic-inline-meta')).toHaveText('text:0:consumed:true');
    await expect(page.getByTestId('esm-dynamic-inline-error')).toHaveText('inline-error-fired');
    await expect(page.getByTestId('esm-dynamic-inline-unexpected-load')).toHaveCount(0);

    const counter = await request.get(`${SUB_ESM_ORIGIN}/__e2e__/request-count?path=${dynamicPath}`);
    expect(((await counter.json()) as { count: number }).count).toBe(1);
    expect(await readMainRealmGlobal(page, '__DYNAMIC_ESM_POLLUTION__')).toBeUndefined();
    expect(await readMainRealmGlobal(page, '__DYNAMIC_INLINE_ESM__')).toBeUndefined();
  });

  test('mounts an entry whose module script uses uppercase type="MODULE" without deadlocking the HTML stream', async ({
    page,
  }) => {
    const entryUrl = `${SUB_ESM_ORIGIN}/entry.js`;
    const entryRequests: Array<{ url: string; resourceType: string }> = [];
    page.on('request', (req) => {
      if (req.url().startsWith(entryUrl)) {
        entryRequests.push({ url: req.url(), resourceType: req.resourceType() });
      }
    });

    const status = await loadApp(page, 'sub-esm-uppercase', { loadTimeout: 5000 });
    expect(status).toBe('MOUNTED');
    await expect(page.getByTestId('esm-title')).toHaveText('esm mounted');

    const container = page.locator('#container-sub-esm-uppercase');
    await expect(
      container.locator(`script[type="MODULE"][entry][src="${entryUrl}"][data-consumed="true"]`),
    ).toHaveCount(1);
    expect(entryRequests).toHaveLength(1);
    expect(entryRequests[0]?.resourceType).not.toBe('script');
    expect(await readMainRealmGlobal(page, '__ESM_POLLUTION__')).toBeUndefined();
  });

  test('recognizes consumed module scripts across duplicated @qiankunjs/shared copies', async ({ page }) => {
    const status = await loadAppWithDuplicateSharedCopy(page, 'sub-esm', 'sub-esm-dup-shared');
    expect(status).toBe('MOUNTED');
    await expect(page.locator('#container-sub-esm-dup-shared').getByTestId('esm-title')).toHaveText('esm mounted');
    expect(await readMainRealmGlobal(page, '__ESM_POLLUTION__')).toBeUndefined();
  });

  test('does not double-fire hooks or reject entry resolution when an onLoad hook throws', async ({ page }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
          };
        }
      ).__ESM_RACE__.verifyThrowingOnLoadHook(),
    );

    expect(result).toEqual({
      entryResolved: true,
      entryMountExportType: 'function',
      entryLoadCalls: 1,
      entryErrorCalls: 0,
      secondLoadCalls: 1,
      secondErrorCalls: 0,
      thirdRan: true,
      dynamicErrorLoadCalls: 1,
      dynamicErrorErrorCalls: 0,
      dynamicErrorThrew: 'dynamic onLoad threw',
      dynamicSyntaxLoadCalls: 1,
      dynamicSyntaxErrorCalls: 0,
      dynamicSyntaxThrew: 'dynamic onLoad threw syntax',
    });
  });

  test('mounts acyclic ESM micro-app under strict CSP without unsafe-inline and injects 0 import maps', async ({
    page,
  }) => {
    const cspViolations: Array<{ effectiveDirective: string; blockedURI: string }> = [];
    await page.addInitScript(() => {
      const violations: Array<{ effectiveDirective: string; blockedURI: string }> = [];
      Object.assign(window, { __E2E_CSP_VIOLATIONS__: violations });
      document.addEventListener('securitypolicyviolation', (event) => {
        violations.push({ effectiveDirective: event.effectiveDirective, blockedURI: event.blockedURI });
      });
    });

    const response = await page.goto('/?csp-no-inline-script');
    expect(response?.ok()).toBe(true);
    const policy = response?.headers()['content-security-policy'];
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("script-src 'self' blob:");
    expect(policy).toContain("object-src 'none'");
    expect(policy).not.toContain("'unsafe-eval'");
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);

    const status = await loadApp(page, 'sub-esm');
    expect(status).toBe('MOUNTED');
    await expect(page.getByTestId('esm-title')).toHaveText('esm mounted');
    await expect(page.getByTestId('esm-counters')).toHaveText('mount:1,importedCount:1');
    await expect(page.locator('script[type="importmap"]')).toHaveCount(0);

    const observedViolations = await page.evaluate(
      () => (window as unknown as { __E2E_CSP_VIOLATIONS__: typeof cspViolations }).__E2E_CSP_VIOLATIONS__,
    );
    expect(observedViolations).toEqual([]);
    expect(await readMainRealmGlobal(page, '__ESM_POLLUTION__')).toBeUndefined();
  });

  test('mounts cyclic ESM micro-app with cspNonce under strict nonce CSP and keeps live bindings and dynamic import singleton', async ({
    page,
    browserName,
  }) => {
    test.fail(browserName === 'firefox', FIREFOX_ESM_LIMITATION);
    const nonce = 'qkE2eNonce42';
    await page.addInitScript(() => {
      const violations: Array<{ effectiveDirective: string; blockedURI: string }> = [];
      Object.assign(window, { __E2E_CSP_VIOLATIONS__: violations });
      document.addEventListener('securitypolicyviolation', (event) => {
        violations.push({ effectiveDirective: event.effectiveDirective, blockedURI: event.blockedURI });
      });
    });

    const response = await page.goto(`/?csp-nonce=${nonce}`);
    expect(response?.ok()).toBe(true);
    const policy = response?.headers()['content-security-policy'];
    expect(policy).toContain(`script-src 'self' 'nonce-${nonce}' blob:`);
    expect(policy).toContain("object-src 'none'");
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);

    const status = await loadApp(page, 'sub-esm-cyclic', { sandbox: { cspNonce: nonce } });
    expect(status).toBe('MOUNTED');
    await expect(page.getByTestId('esm-cyclic-mutual')).toHaveText('B-saw-2:2');
    await expect(page.getByTestId('esm-cyclic-ping')).toHaveText('A->B(live=3)');
    await expect(page.getByTestId('esm-cyclic-singleton')).toHaveText('true:3');

    const mapInfo = await page.evaluate(() => {
      const scripts = Array.from(
        document.querySelectorAll<HTMLScriptElement>('script[type="importmap"][data-qiankun="esm"]'),
      );
      return {
        count: scripts.length,
        nonces: scripts.map((s) => s.nonce),
        keys: scripts.flatMap((s) => Object.keys(JSON.parse(s.textContent || '{}').imports ?? {})),
        violations: (window as unknown as { __E2E_CSP_VIOLATIONS__: unknown[] }).__E2E_CSP_VIOLATIONS__,
      };
    });
    expect(mapInfo.count).toBe(1);
    expect(mapInfo.nonces).toEqual([nonce]);
    // Only the single cycle back-edge enters the import map; runtime and acyclic edges stay direct-blob.
    expect(mapInfo.keys).toHaveLength(1);
    expect(mapInfo.keys.some((k) => k.endsWith('/__runtime__'))).toBe(false);
    expect(mapInfo.violations).toEqual([]);
    expect(await readMainRealmGlobal(page, '__CYCLIC_ESM_POLLUTION__')).toBeUndefined();
  });

  test('mounts when CSP allows blob scripts but omits unsafe-eval', async ({ page }) => {
    const response = await page.goto('/?csp-no-eval');
    expect(response?.ok()).toBe(true);
    const policy = response?.headers()['content-security-policy'];
    expect(policy).toContain('script-src');
    expect(policy).toContain('blob:');
    expect(policy).not.toContain("'unsafe-eval'");

    const status = await loadApp(page, 'sub-esm');
    expect(status).toBe('MOUNTED');
    await expect(page.getByTestId('esm-title')).toHaveText('esm mounted');
  });

  test('window pollution from the esm app is invisible from the main realm', async ({ page }) => {
    await loadApp(page, 'sub-esm');
    await expect(page.getByTestId('esm-title')).toBeVisible();

    expect(await readMainRealmGlobal(page, '__ESM_POLLUTION__')).toBeUndefined();
  });

  test('main realm globals stay readable inside the esm sandbox', async ({ page }) => {
    await loadApp(page, 'sub-esm');

    await expect(page.getByTestId('esm-main-global')).toHaveText('value-from-main');
  });

  test('sandbox globals participates in ESM global rewriting without leaking', async ({ page }) => {
    await loadApp(page, 'sub-esm', { sandbox: { globals: { e2eExtraGlobal: 'esm-extra' } } });

    await expect(page.getByTestId('esm-extra-global')).toHaveText('esm-extra');
    expect(await readMainRealmGlobal(page, 'e2eExtraGlobal')).toBeUndefined();
  });

  test('a custom importHook can mount a precompiled module without fetching or rewriting it', async ({ page }) => {
    const key = 'precompiled-hook';
    const status = await loadAppWithPrecompiledHook(page, key);
    expect(status).toBe('MOUNTED');
    await expect(page.locator(`#container-${key}`).getByTestId('precompiled-hook')).toHaveText(
      'static dependency:linked-path:value-from-main:sub-esm',
    );
    expect(await readHookMetrics(page, key)).toEqual({ hookCalls: 2, moduleFetches: 0 });
    expect(await readMainRealmGlobal(page, '__PRECOMPILED_HOOK_POLLUTION__')).toBeUndefined();
  });

  test('runtime-created dunder globals stay readable as bare identifiers across modules', async ({ page }) => {
    await loadApp(page, 'sub-esm');

    // __RUNTIME_FLAG__ written by a dep module at eval time, read bare by the entry;
    // __SELF_FLAG__ written after its reader module's bindings were created (live-binding path)
    await expect(page.getByTestId('esm-flags')).toHaveText('runtime:flag-on,self:self-on');

    // the flags live in the sandbox only, never on the main realm
    expect(await readMainRealmGlobal(page, '__RUNTIME_FLAG__')).toBeUndefined();
    expect(await readMainRealmGlobal(page, '__SELF_FLAG__')).toBeUndefined();
  });

  test('remount reuses the cached module namespace', async ({ page }) => {
    await loadApp(page, 'sub-esm');
    await unmountApp(page, 'sub-esm');
    const status = await loadApp(page, 'sub-esm');
    expect(status).toBe('MOUNTED');

    // module-level state survives remount: the graph was cached, not re-evaluated
    await expect(page.getByTestId('esm-counters')).toHaveText('mount:2,importedCount:2');
  });

  test('modulepreload warms up the engine moduleFetch pool and is reused with zero duplicate requests', async ({
    page,
    request,
  }) => {
    // isolate from CI retries / --repeat-each residue; the module is only ever requested
    // by this test's fixture graph, so parallel workers cannot pollute the count
    await request.get(`${SUB_ESM_ORIGIN}/__e2e__/reset-request-count?path=${PRELOADED_MODULE_PATH}`);

    const status = await loadApp(page, 'sub-esm-preload');
    expect(status).toBe('MOUNTED');
    await expect(page.getByTestId('esm-preload-marker')).toHaveText('preloaded:on');

    // Handled via compartment.preloadModule into moduleFetch: the <link> is neutralized
    // (href moved to data-href, data-consumed="true") so the browser never issues a duplicate request.
    const container = page.locator('#container-sub-esm-preload');
    const consumedLink = container.locator(`link[rel="modulepreload"][data-consumed="true"]`);
    await expect(consumedLink).toHaveCount(1);
    await expect(consumedLink).toHaveAttribute('data-href', `${SUB_ESM_ORIGIN}${PRELOADED_MODULE_PATH}`);
    expect(await consumedLink.getAttribute('href')).toBeNull();
    await expect(page.locator('script[type="importmap"]')).toHaveCount(0);

    // The single request came from fetch() (moduleFetch pool), never a duplicate native <link> fetch.
    const initiators = await page.evaluate(
      (url) => performance.getEntriesByName(url).map((entry) => (entry as PerformanceResourceTiming).initiatorType),
      `${SUB_ESM_ORIGIN}${PRELOADED_MODULE_PATH}`,
    );
    expect(initiators).toContain('fetch');
    expect(initiators).not.toContain('link');

    // Exactly one server hit even under Cache-Control: no-store: subsequent import() reused the
    // in-flight/cached preload inside moduleFetch.
    const counter = await request.get(`${SUB_ESM_ORIGIN}/__e2e__/request-count?path=${PRELOADED_MODULE_PATH}`);
    expect(((await counter.json()) as { count: number }).count).toBe(1);
  });

  test('resolves concurrent dynamic imports with colliding modules without flushing stale import map entries', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      errors.push(err.message);
    });

    const status = await loadApp(page, 'sub-esm-concurrent-dynamic');
    expect(status).toBe('MOUNTED');
    await expect(page.getByTestId('esm-concurrent-shared')).toHaveText('a:shared-colliding|b:shared-colliding');
    await expect(page.getByTestId('esm-concurrent-independent')).toHaveText('independent-colliding|fast-ok');
    expect(errors).toEqual([]);
    expect(await readMainRealmGlobal(page, '__CONCURRENT_SHARED__')).toBeUndefined();
    expect(await readMainRealmGlobal(page, '__CONCURRENT_INDEPENDENT__')).toBeUndefined();
  });

  test('awaits an in-flight shared colliding probe across concurrent native graphs', async ({ page }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
          };
        }
      ).__ESM_RACE__.verifySharedProbeBarrier(),
    );

    expect(result.initialCollisionProbeCalls).toBe(1);
    expect(result.bSettledDuringGate).toBe(false);
    expect(result.aSettledDuringGate).toBe(false);
    expect(result.sharedInImportMapDuringGate).toBe(false);
    expect(result.branchA).toBe('a:shared-colliding');
    expect(result.branchB).toBe('b:shared-colliding');
    expect(result.sandboxValue).toBe('shared-colliding');
    expect(result.mainValue).toBeUndefined();
  });

  test('skips probing clean modules while safely recovering all top-level collision edge cases', async ({ page }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
          };
        }
      ).__ESM_RACE__.verifyScannerAndProbeSafety(),
    );

    expect(result).toEqual({
      cleanProbeCount: 0,
      cleanResult: 'fn-var:fn-const|arrow-var|true',
      cleanMainLeak: undefined,
      usingResult: 'using-ok:false',
      destructuringResult: '/destr-ok',
      multilineCommaResult: '1:comma-ok',
      regexDivResult: 're-ok:true:3:0.5',
      varBlockResult: 'var-block-ok',
      forAwaitResult: 'for-await-1',
      labeledForVarResult: 'label-ok',
      exportDefaultAsyncGenResult: 'gen-ok',
      unicodeEscapeResult: 'unicode-ok',
      inlineCollidingResult: 'inline-ok',
      inlineSandboxValue: 'inline-ok',
      inlineMainLeak: undefined,
    });
  });

  test('does not flush another graph’s un-probed colliding entry while a sibling graph completes', async ({ page }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
          };
        }
      ).__ESM_RACE__.verifyIndependentFlushBarrier(),
    );

    expect(result.fastResult).toBe('fast-ok');
    expect(result.slowInImportMapWhilePending).toBe(false);
    expect(result.slowBlobCreatedWhilePending).toBe(false);
    expect(result.slowSettledWhilePending).toBe(false);
    expect(result.slowResult).toBe('independent-colliding');
    expect(result.slowBlobCreatedAfterRelease).toBe(true);
    expect(result.importMapCount).toBe(0);
    expect(result.sandboxValue).toBe('independent-colliding');
    expect(result.mainValue).toBeUndefined();
  });

  test('concurrent module graph preparation does not publish provisional blob URLs before probe settles', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const createdNonProbeSourceUrls: string[] = [];
      Object.assign(window, { __E2E_CREATED_NON_PROBE_MODULES__: createdNonProbeSourceUrls });
      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        const url = origCreateObjectURL(obj);
        if (obj instanceof Blob && obj.type === 'text/javascript') {
          void obj.text().then((code) => {
            if (!code.includes('/__probe__')) {
              const match = /\/\/# sourceURL=(\S+)/.exec(code);
              if (match?.[1]) createdNonProbeSourceUrls.push(match[1]);
            }
          });
        }
        return url;
      };
    });
    await page.goto('/');

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    let markDelayedRequested!: () => void;
    const delayedRequested = new Promise<void>((resolve) => {
      markDelayedRequested = resolve;
    });
    let releaseFast!: () => void;
    const fastGate = new Promise<void>((resolve) => {
      releaseFast = resolve;
    });

    await page.route(`${SUB_ESM_ORIGIN}/modules/delayed.js`, async (route) => {
      markDelayedRequested();
      await delayedGate;
      await route.continue();
    });
    await page.route(`${SUB_ESM_ORIGIN}/concurrent-fast.js`, async (route) => {
      await fastGate;
      await route.continue();
    });

    const readCreatedModuleSourceUrls = () =>
      page.evaluate(() => [
        ...(window as unknown as { __E2E_CREATED_NON_PROBE_MODULES__: string[] }).__E2E_CREATED_NON_PROBE_MODULES__,
      ]);

    const loadPromise = loadApp(page, 'sub-esm-concurrent');

    try {
      // Wait until shared-collision.js has been fetched while Graph A is still blocked on delayed.js.
      await Promise.all([page.waitForResponse(`${SUB_ESM_ORIGIN}/modules/shared-collision.js`), delayedRequested]);
      // Let fetch().text() + compileModuleSource() finish creating shared-collision's provisional module entry.
      await page.evaluate(() => Promise.resolve());

      // Release Graph B (concurrent-fast.js) and wait until its own final blob is published.
      releaseFast();
      await expect
        .poll(readCreatedModuleSourceUrls)
        .toEqual(expect.arrayContaining([expect.stringContaining('/concurrent-fast.js')]));

      // Graph B's publish must not expose Graph A's unprobed shared-collision.js blob URL or inject any import maps.
      const midModules = await readCreatedModuleSourceUrls();
      expect(midModules.some((url) => url.includes('/modules/shared-collision.js'))).toBe(false);
      await expect(page.locator('script[type="importmap"]')).toHaveCount(0);

      // Now unblock delayed.js so Graph A probes shared-collision.js (collides on `history`,
      // rebuilds), publishes the settled direct-blob URL, and mounts cleanly.
      releaseDelayed();
      expect(await loadPromise).toBe('MOUNTED');
      await expect(page.getByTestId('esm-concurrent-result')).toHaveText('42:slow-ok:local-history');
      await expect(page.getByTestId('esm-concurrent-fast')).toHaveText('fast-done');
      await expect(page.locator('script[type="importmap"]')).toHaveCount(0);
      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(await readMainRealmGlobal(page, '__SHARED_COLLISION_HISTORY__')).toBeUndefined();
      expect(await readMainRealmGlobal(page, '__CONCURRENT_FAST_RAN__')).toBeUndefined();
    } finally {
      releaseFast();
      releaseDelayed();
      await loadPromise.catch(() => undefined);
    }
  });

  test('executes last-collision modules zero times during probe and once on import before and after runtime publication', async ({
    page,
  }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
            verifyLastCollisionProbeSafety(): Promise<{
              preRuntimeSideEffectsAfterLoad: number;
              preRuntimeSideEffectsAfterImport: number;
              preRuntimeResult: unknown;
              postRuntimeSideEffectsAfterLoad: number;
              postRuntimeSideEffectsAfterImport: number;
              postRuntimeResult: unknown;
            }>;
          };
        }
      ).__ESM_RACE__.verifyLastCollisionProbeSafety(),
    );

    expect(result).toEqual({
      preRuntimeSideEffectsAfterLoad: 0,
      preRuntimeSideEffectsAfterImport: 1,
      preRuntimeResult: 'last-collision-ok',
      postRuntimeSideEffectsAfterLoad: 0,
      postRuntimeSideEffectsAfterImport: 1,
      postRuntimeResult: 'post-runtime-ok',
    });
  });

  test('handles inline source maps, reuses compiled body without wasted blobs on multi-collision rebuilds, and parses CR import comments', async ({
    page,
  }) => {
    await page.goto('/esm-race.html');
    const expectedOrigin = new URL(page.url()).origin;
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
          };
        }
      ).__ESM_RACE__.verifySourceMapRebuildAndImportComments(),
    );

    expect(result).toEqual({
      base64ContainsPayloadToken: true,
      base64DestructuredLine: 'const { location } = __qk_view;',
      base64RemappedSources: ['https://l3-rewrite.local/src/sourcemap-base64.ts'],
      base64RemappedMappings: ';;AAAA',
      base64RemappedUtf8Preserved: true,
      base64Origin: expectedOrigin,
      base64Value: 'map-ok',
      urlMapHasRuntimeImport: false,
      urlMapValue: 'url-map-ok',
      multiImportHookCalls: 1,
      multiResolveHookCalls: 1,
      multiModuleBlobsCreated: 1,
      multiProbeBlobsCreated: 3,
      multiProbeBlobsRevoked: 3,
      multiResult: 'dep-ok:local-history:local-location',
      multiSandboxValue: 'dep-ok:local-history:local-location',
      multiMainLeak: undefined,
      crImportResult: 'cr-import-window',
      crImportDestructuredWindow: false,
      crImportProbeCount: 0,
    });
  });

  test('subscribes to global writes lazily only when a module uses dunder live bindings', async ({ page }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
          };
        }
      ).__ESM_RACE__.verifyLazyGlobalSubscription(),
    );

    expect(result).toEqual({
      subscribeCallsAfterPlain: 0,
      activeListenersAfterPlain: 0,
      listenerInvocationsAfterPlain: 0,
      plainResult: 1,
      sandboxFoo: 1,
      mainFooLeak: undefined,
      subscribeCallsAfterDunder: 1,
      activeListenersAfterDunder: 1,
      flagBeforeWrite: undefined,
      flagAfterWrite: 'refreshed-ok',
      mainFlagLeak: undefined,
      activeListenersAfterDispose: 0,
    });
  });

  test('executes a 20-module clean ESM graph with zero probes and exact moduleCount + 1 blobs', async ({ page }) => {
    await page.goto('/esm-race.html');
    const result = await page.evaluate(() =>
      (
        window as unknown as {
          __ESM_RACE__: {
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
      ).__ESM_RACE__.verifyCleanMultiModuleStructuralGate(),
    );

    expect(result).toEqual({
      moduleCount: 20,
      probeImportCount: 0,
      probeBlobsCreated: 0,
      createdBlobs: 21,
      revokedBlobsAfterDispose: 21,
      executedModules: 20,
      totalSum: 190,
      mainLeak: undefined,
    });
  });

  test('reclaims bare ESM initial & lazy module intervals, window listeners, and document listeners across mount -> unmount -> remount -> unmount without harming host listeners', async ({
    page,
  }) => {
    const startTime = Date.now();
    await page.clock.install({ time: startTime });
    // Freeze the virtual clock before loading so timers only advance on explicit `clock.runFor(...)`,
    // eliminating wall-clock races on slow CI runners.
    await page.clock.pauseAt(startTime);

    // Register host listeners on the exact same event names to verify sub-app teardown never harms host listeners.
    await page.evaluate(() => {
      const hostCounts: Record<string, number> = {
        winBoot: 0,
        winMount: 0,
        winLazy: 0,
        docBoot: 0,
        docMount: 0,
        docLazy: 0,
      };
      (window as unknown as Record<string, unknown>).__HOST_SIDE_EFFECT_COUNTS__ = hostCounts;
      window.addEventListener('e2e-win-boot', () => {
        hostCounts.winBoot += 1;
      });
      window.addEventListener('e2e-win-mount', () => {
        hostCounts.winMount += 1;
      });
      window.addEventListener('e2e-win-lazy', () => {
        hostCounts.winLazy += 1;
      });
      document.addEventListener('e2e-doc-boot', () => {
        hostCounts.docBoot += 1;
      });
      document.addEventListener('e2e-doc-mount', () => {
        hostCounts.docMount += 1;
      });
      document.addEventListener('e2e-doc-lazy', () => {
        hostCounts.docLazy += 1;
      });
    });

    const readCounts = () =>
      page.evaluate(() => {
        const readAttr = (metric: string) => Number(document.documentElement.getAttribute(`data-se-${metric}`) || '0');
        return {
          winBoot: readAttr('win-boot'),
          winBootSameA: readAttr('win-boot-same-a'),
          winBootSameB: readAttr('win-boot-same-b'),
          docBoot: readAttr('doc-boot'),
          intervalBoot: readAttr('interval-boot'),
          winMountA: readAttr('win-mount-a'),
          winMountB: readAttr('win-mount-b'),
          docMountA: readAttr('doc-mount-a'),
          docMountB: readAttr('doc-mount-b'),
          intervalMount: readAttr('interval-mount'),
          winLazyA: readAttr('win-lazy-a'),
          winLazyB: readAttr('win-lazy-b'),
          docLazyA: readAttr('doc-lazy-a'),
          docLazyB: readAttr('doc-lazy-b'),
          intervalLazy: readAttr('interval-lazy'),
          host: {
            ...((window as unknown as Record<string, unknown>).__HOST_SIDE_EFFECT_COUNTS__ as Record<string, number>),
          },
        };
      });

    const dispatchAll = () =>
      page.evaluate(() => {
        window.dispatchEvent(new Event('e2e-win-boot'));
        window.dispatchEvent(new Event('e2e-win-boot-same'));
        window.dispatchEvent(new Event('e2e-win-mount'));
        window.dispatchEvent(new Event('e2e-win-lazy'));
        document.dispatchEvent(new Event('e2e-doc-boot'));
        document.dispatchEvent(new Event('e2e-doc-mount'));
        document.dispatchEvent(new Event('e2e-doc-lazy'));
      });

    // Mount #1
    expect(await loadApp(page, 'sub-esm-side-effects')).toBe('MOUNTED');
    await expect(page.getByTestId('esm-side-effects-mounted')).toHaveText('mount:1');

    await dispatchAll();
    await page.clock.runFor(100);
    const afterMount1 = await readCounts();
    expect(afterMount1.winBoot).toBe(1);
    expect(afterMount1.winBootSameA).toBe(1);
    expect(afterMount1.winBootSameB).toBe(1);
    expect(afterMount1.docBoot).toBe(1);
    expect(afterMount1.winMountA).toBe(1);
    expect(afterMount1.winMountB).toBe(1);
    expect(afterMount1.docMountA).toBe(1);
    expect(afterMount1.docMountB).toBe(1);
    expect(afterMount1.winLazyA).toBe(1);
    expect(afterMount1.winLazyB).toBe(1);
    expect(afterMount1.docLazyA).toBe(1);
    expect(afterMount1.docLazyB).toBe(1);
    expect(afterMount1.intervalBoot).toBe(2);
    expect(afterMount1.intervalMount).toBe(2);
    expect(afterMount1.intervalLazy).toBe(2);
    expect(afterMount1.host).toEqual({
      winBoot: 1,
      winMount: 1,
      winLazy: 1,
      docBoot: 1,
      docMount: 1,
      docLazy: 1,
    });

    // Unmount #1: ALL sub-app listeners and intervals must stop; host listeners must keep firing.
    expect(await unmountApp(page, 'sub-esm-side-effects')).toBe('NOT_MOUNTED');
    const snapshotUnmount1 = await readCounts();

    await dispatchAll();
    await page.clock.runFor(250);
    const afterUnmount1 = await readCounts();
    expect(afterUnmount1).toEqual({
      ...snapshotUnmount1,
      host: {
        winBoot: 2,
        winMount: 2,
        winLazy: 2,
        docBoot: 2,
        docMount: 2,
        docLazy: 2,
      },
    });

    // Warm remount #2: top-level bootstrap listeners & interval must auto-restore (1x),
    // mount #1 listeners & intervals must stay gone (not doubled!), and cached lazy module
    // must register mount #2 listeners & intervals through its still-valid frozen bindings.
    expect(await remountApp(page, 'sub-esm-side-effects')).toBe('MOUNTED');
    await expect(page.getByTestId('esm-side-effects-mounted')).toHaveText('mount:2');

    const beforeDispatchMount2 = await readCounts();
    await dispatchAll();
    await page.clock.runFor(100);
    const afterMount2 = await readCounts();

    expect(afterMount2.winBoot - beforeDispatchMount2.winBoot).toBe(1);
    expect(afterMount2.winBootSameA - beforeDispatchMount2.winBootSameA).toBe(1);
    expect(afterMount2.winBootSameB - beforeDispatchMount2.winBootSameB).toBe(1);
    expect(afterMount2.docBoot - beforeDispatchMount2.docBoot).toBe(1);
    expect(afterMount2.winMountA - beforeDispatchMount2.winMountA).toBe(1);
    expect(afterMount2.winMountB - beforeDispatchMount2.winMountB).toBe(1);
    expect(afterMount2.docMountA - beforeDispatchMount2.docMountA).toBe(1);
    expect(afterMount2.docMountB - beforeDispatchMount2.docMountB).toBe(1);
    expect(afterMount2.winLazyA - beforeDispatchMount2.winLazyA).toBe(1);
    expect(afterMount2.winLazyB - beforeDispatchMount2.winLazyB).toBe(1);
    expect(afterMount2.docLazyA - beforeDispatchMount2.docLazyA).toBe(1);
    expect(afterMount2.docLazyB - beforeDispatchMount2.docLazyB).toBe(1);
    // 100ms / 50ms === 2 ticks each (proves mount #1 intervals were truly cleared, not doubled to 4!)
    expect(afterMount2.intervalBoot - beforeDispatchMount2.intervalBoot).toBe(2);
    expect(afterMount2.intervalMount - beforeDispatchMount2.intervalMount).toBe(2);
    expect(afterMount2.intervalLazy - beforeDispatchMount2.intervalLazy).toBe(2);
    expect(afterMount2.host).toEqual({
      winBoot: 3,
      winMount: 3,
      winLazy: 3,
      docBoot: 3,
      docMount: 3,
      docLazy: 3,
    });

    // Unmount #2: zero leaks again, host listeners still intact.
    expect(await unmountApp(page, 'sub-esm-side-effects')).toBe('NOT_MOUNTED');
    const snapshotUnmount2 = await readCounts();

    await dispatchAll();
    await page.clock.runFor(250);
    const afterUnmount2 = await readCounts();
    expect(afterUnmount2).toEqual({
      ...snapshotUnmount2,
      host: {
        winBoot: 4,
        winMount: 4,
        winLazy: 4,
        docBoot: 4,
        docMount: 4,
        docLazy: 4,
      },
    });
  });
});
