import { expect, test } from '@playwright/test';
import { loadApp, loadAppWithStoragePlugin, readMainRealmGlobal, unmountApp } from './helpers';

test.describe('js sandbox isolation', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  test('sub app window pollution is invisible from the main realm', async ({ page }) => {
    await loadApp(page, 'sub-classic');
    await expect(page.getByTestId('classic-title')).toBeVisible();

    expect(await readMainRealmGlobal(page, '__CLASSIC_POLLUTION__')).toBeUndefined();
  });

  test('classic scripts run when CSP omits unsafe-eval', async ({ page }) => {
    const response = await page.goto('/?csp-no-eval');
    expect(response?.ok()).toBe(true);
    const policy = response?.headers()['content-security-policy'];
    expect(policy).toContain('script-src');
    expect(policy).toContain('blob:');
    expect(policy).not.toContain("'unsafe-eval'");

    await loadApp(page, 'sub-classic');
    await expect(page.getByTestId('classic-title')).toHaveText('classic mounted');
  });

  test('main realm globals stay readable through the sandbox', async ({ page }) => {
    await loadApp(page, 'sub-classic');

    await expect(page.getByTestId('classic-main-global')).toHaveText('value-from-main');
  });

  test('sandbox globals exposes a value without polluting the main realm', async ({ page }) => {
    await loadApp(page, 'sub-classic', { sandbox: { globals: { __E2E_CLASSIC_EXTRA__: 'classic-extra' } } });

    await expect(page.getByTestId('classic-extra-global')).toHaveText('classic-extra');
    expect(await readMainRealmGlobal(page, '__E2E_CLASSIC_EXTRA__')).toBeUndefined();
  });

  test('a public-API-only plugin can prefix localStorage per compartment', async ({ page }) => {
    await page.evaluate(() => localStorage.clear());
    await loadAppWithStoragePlugin(page, 'first:', 'storage-first', 'one');
    await loadAppWithStoragePlugin(page, 'second:', 'storage-second', 'two');

    await expect(page.locator('#container-storage-first').getByTestId('storage-plugin-result')).toHaveText('one');
    await expect(page.locator('#container-storage-second').getByTestId('storage-plugin-result')).toHaveText('two');
    await expect(page.locator('#container-storage-first').getByTestId('storage-plugin-named-result')).toHaveText(
      'one-named',
    );
    await expect(page.locator('#container-storage-second').getByTestId('storage-plugin-named-result')).toHaveText(
      'two-named',
    );
    await expect(page.locator('#container-storage-first').getByTestId('storage-plugin-meta-result')).toHaveText(
      'has:true|keys:namedProbe,probe|descriptor:one-named|length:2|indexed:namedProbe,probe|deleted:true',
    );
    await expect(page.locator('#container-storage-second').getByTestId('storage-plugin-meta-result')).toHaveText(
      'has:true|keys:namedProbe,probe|descriptor:two-named|length:2|indexed:namedProbe,probe|deleted:true',
    );

    const stored = await page.evaluate(() => ({
      first: localStorage.getItem('first:probe'),
      firstNamed: localStorage.getItem('first:namedProbe'),
      firstDeleted: localStorage.getItem('first:deleteProbe'),
      second: localStorage.getItem('second:probe'),
      secondNamed: localStorage.getItem('second:namedProbe'),
      secondDeleted: localStorage.getItem('second:deleteProbe'),
      unprefixed: localStorage.getItem('probe'),
      unprefixedNamed: localStorage.getItem('namedProbe'),
    }));
    expect(stored).toEqual({
      first: 'one',
      firstNamed: 'one-named',
      firstDeleted: null,
      second: 'two',
      secondNamed: 'two-named',
      secondDeleted: null,
      unprefixed: null,
      unprefixedNamed: null,
    });
  });

  test('main realm stays clean after unmount', async ({ page }) => {
    await loadApp(page, 'sub-classic');
    await unmountApp(page, 'sub-classic');

    expect(await readMainRealmGlobal(page, '__CLASSIC_POLLUTION__')).toBeUndefined();
  });

  test('two sub apps pollute neither the main realm nor each other', async ({ page }) => {
    await loadApp(page, 'sub-classic');
    await loadApp(page, 'sub-esm');

    await expect(page.getByTestId('classic-title')).toBeVisible();
    await expect(page.getByTestId('esm-title')).toBeVisible();

    expect(await readMainRealmGlobal(page, '__CLASSIC_POLLUTION__')).toBeUndefined();
    expect(await readMainRealmGlobal(page, '__ESM_POLLUTION__')).toBeUndefined();
  });

  test('leaked intervals are reclaimed by the sandbox on unmount', async ({ page }) => {
    await page.clock.install();
    await loadApp(page, 'sub-misbehaving');

    // Advance virtual clock deterministically so the 50ms interval ticks without real-time sleeps
    const ticksLocator = page.locator('html');
    await page.clock.runFor(200);
    await expect(ticksLocator).toHaveAttribute('data-leak-ticks', /[1-9]/);

    await unmountApp(page, 'sub-misbehaving');
    const ticksAtUnmount = await ticksLocator.getAttribute('data-leak-ticks');

    // Negative assertion via explicit clock advance (>4 interval periods of 50ms):
    // the counter must not advance because the sandbox cleared the leaked interval
    await page.clock.runFor(300);
    await expect(ticksLocator).toHaveAttribute('data-leak-ticks', ticksAtUnmount!);
  });
});

type SandboxControllerHandle = {
  instance: {
    globalThis: Window & Record<string, unknown>;
  };
  mount(container?: HTMLElement): Promise<void>;
  unmount(): Promise<void>;
  dispose(): Promise<void>;
};

type SandboxHarnessWindow = Window & {
  __SANDBOX_UNDER_TEST__: {
    createSandbox(
      appName: string,
      options?: {
        container?: HTMLElement;
        nodeTransformer?: <T extends Node>(node: T) => T;
        fetch?: typeof fetch;
      },
    ): SandboxControllerHandle;
  };
};

test.describe('documentView wrapper caching and monkey-patch safety', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/sandbox-stylesheets.html');
  });

  test('caches createElement and querySelector wrappers and observes host post-install patches', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const nativeCreateElement = document.createElement;
      const nativeQuerySelector = document.querySelector;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('doc-view-cache', { container });

      try {
        await controller.mount(container);
        const doc = controller.instance.globalThis.document;

        const ce1 = doc.createElement;
        const ce2 = doc.createElement;
        const qs1 = doc.querySelector;
        const qs2 = doc.querySelector;

        const ceStable = ce1 === ce2;
        const qsStable = qs1 === qs2;
        const ceLength = ce1.length;
        const qsLength = qs1.length;
        const initialTag = ce1('span').tagName;
        const initialHeadMatch = qs1('head') === container.querySelector('qiankun-head');

        const hostCreatedTags: string[] = [];
        const hostQueriedSelectors: string[] = [];

        document.createElement = function hostCreateElement(
          this: Document,
          tagName: string,
          options?: ElementCreationOptions,
        ) {
          hostCreatedTags.push(tagName);
          return nativeCreateElement.call(this, tagName, options);
        } as typeof document.createElement;

        document.querySelector = function hostQuerySelector(this: Document, selector: string) {
          hostQueriedSelectors.push(selector);
          return nativeQuerySelector.call(this, selector);
        } as typeof document.querySelector;

        const updatedCe = doc.createElement;
        const updatedQs = doc.querySelector;
        const ceUpdated = updatedCe !== ce1 && updatedCe === doc.createElement;
        const qsUpdated = updatedQs !== qs1 && updatedQs === doc.querySelector;

        const createdEl = doc.createElement('div');
        const queriedMissing = doc.querySelector('.host-post-patch-probe');
        const virtualHeadMatch = doc.querySelector('head') === container.querySelector('qiankun-head');
        const virtualBodyMatch = (doc.querySelector('body') as Element | null) === container;

        return {
          ceStable,
          qsStable,
          ceLength,
          qsLength,
          initialTag,
          initialHeadMatch,
          ceUpdated,
          qsUpdated,
          createdTag: createdEl.tagName,
          createdIsDiv: createdEl instanceof HTMLDivElement,
          queriedMissing,
          virtualHeadMatch,
          virtualBodyMatch,
          hostCreatedTags,
          hostQueriedSelectors,
        };
      } finally {
        document.createElement = nativeCreateElement;
        document.querySelector = nativeQuerySelector;
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      ceStable: true,
      qsStable: true,
      ceLength: 0,
      qsLength: 0,
      initialTag: 'SPAN',
      initialHeadMatch: true,
      ceUpdated: true,
      qsUpdated: true,
      createdTag: 'DIV',
      createdIsDiv: true,
      queriedMissing: null,
      virtualHeadMatch: true,
      virtualBodyMatch: true,
      hostCreatedTags: ['div'],
      hostQueriedSelectors: ['.host-post-patch-probe'],
    });
  });

  test('supports two-layer app monkey-patches without infinite recursion and restores cleanly', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const nativeCreateElement = document.createElement;
      const nativeQuerySelector = document.querySelector;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('doc-view-two-layer', { container });

      try {
        await controller.mount(container);
        const doc = controller.instance.globalThis.document;
        const ceTrace: string[] = [];

        const origCe1 = doc.createElement;
        doc.createElement = function layer1(this: Document, tagName: string, options?: ElementCreationOptions) {
          ceTrace.push(`layer1:${tagName}`);
          return origCe1.call(this, tagName, options);
        } as typeof document.createElement;

        const origCe2 = doc.createElement;
        doc.createElement = function layer2(this: Document, tagName: string, options?: ElementCreationOptions) {
          ceTrace.push(`layer2:${tagName}`);
          return origCe2.call(this, tagName, options);
        } as typeof document.createElement;

        const sectionEl = doc.createElement('section');
        const twoLayerCeTrace = [...ceTrace];
        const hostCreateElementUntouched = document.createElement === nativeCreateElement;

        ceTrace.length = 0;
        doc.createElement = origCe2;
        const articleEl = doc.createElement('article');
        const unrolledToLayer1Trace = [...ceTrace];

        ceTrace.length = 0;
        doc.createElement = origCe1;
        const asideEl = doc.createElement('aside');
        const unrolledToNativeTrace = [...ceTrace];

        const qsTrace: string[] = [];
        const origQs1 = doc.querySelector;
        doc.querySelector = function qsLayer1(this: Document, selector: string) {
          qsTrace.push(`qs1:${selector}`);
          return origQs1.call(this, selector);
        } as typeof document.querySelector;

        const origQs2 = doc.querySelector;
        doc.querySelector = function qsLayer2(this: Document, selector: string) {
          qsTrace.push(`qs2:${selector}`);
          return origQs2.call(this, selector);
        } as typeof document.querySelector;

        const headVirtual = doc.querySelector('head') === container.querySelector('qiankun-head');
        const bodyVirtual = (doc.querySelector('body') as Element | null) === container;
        const virtualTrace = [...qsTrace];

        doc.querySelector('.two-layer-probe');
        const twoLayerQsTrace = [...qsTrace];
        const hostQuerySelectorUntouched = document.querySelector === nativeQuerySelector;

        qsTrace.length = 0;
        doc.querySelector = origQs2;
        doc.querySelector('.layer1-only');
        const unrolledQsLayer1Trace = [...qsTrace];

        qsTrace.length = 0;
        doc.querySelector = origQs1;
        doc.querySelector('.native-only');
        const unrolledQsNativeTrace = [...qsTrace];

        return {
          sectionTag: sectionEl.tagName,
          twoLayerCeTrace,
          hostCreateElementUntouched,
          articleTag: articleEl.tagName,
          unrolledToLayer1Trace,
          asideTag: asideEl.tagName,
          unrolledToNativeTrace,
          headVirtual,
          bodyVirtual,
          virtualTrace,
          twoLayerQsTrace,
          hostQuerySelectorUntouched,
          unrolledQsLayer1Trace,
          unrolledQsNativeTrace,
        };
      } finally {
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      sectionTag: 'SECTION',
      twoLayerCeTrace: ['layer2:section', 'layer1:section'],
      hostCreateElementUntouched: true,
      articleTag: 'ARTICLE',
      unrolledToLayer1Trace: ['layer1:article'],
      asideTag: 'ASIDE',
      unrolledToNativeTrace: [],
      headVirtual: true,
      bodyVirtual: true,
      virtualTrace: [],
      twoLayerQsTrace: ['qs2:.two-layer-probe', 'qs1:.two-layer-probe'],
      hostQuerySelectorUntouched: true,
      unrolledQsLayer1Trace: ['qs1:.layer1-only'],
      unrolledQsNativeTrace: [],
    });
  });

  test('does not nest wrappers on repeated save/restore cycles and restores defaults on undefined or null', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('doc-view-restore', { container });

      try {
        await controller.mount(container);
        const doc = controller.instance.globalThis.document;
        const docRecord = doc as unknown as Record<string, unknown>;

        const initialCe = doc.createElement;
        const initialQs = doc.querySelector;

        // Direct save/restore cycles must unwrap instead of stacking wrapper layers.
        for (let i = 0; i < 1000; i += 1) {
          const savedCe = doc.createElement;
          doc.createElement = savedCe;
          const savedQs = doc.querySelector;
          doc.querySelector = savedQs;
        }

        const directCycleCeSame = doc.createElement === initialCe;
        const directCycleQsSame = doc.querySelector === initialQs;

        // Repeated patch -> read -> restore cycles must not accumulate wrapper depth or retain temp wrappers.
        let tempCeCalls = 0;
        let tempQsCalls = 0;
        for (let i = 0; i < 1000; i += 1) {
          const origCe = doc.createElement;
          doc.createElement = function tempCe(tag: string) {
            tempCeCalls += 1;
            return origCe(tag);
          } as typeof document.createElement;
          const patchedCe = doc.createElement;
          if (patchedCe === origCe) throw new Error('expected patched createElement wrapper');
          doc.createElement = origCe;

          const origQs = doc.querySelector;
          doc.querySelector = function tempQs(selector: string) {
            tempQsCalls += 1;
            return origQs(selector);
          } as typeof document.querySelector;
          const patchedQs = doc.querySelector;
          if (patchedQs === origQs) throw new Error('expected patched querySelector wrapper');
          doc.querySelector = origQs;
        }

        const afterCyclesCeCached = doc.createElement === doc.createElement;
        const afterCyclesQsCached = doc.querySelector === doc.querySelector;
        const afterCyclesTag = doc.createElement('p').tagName;
        const afterCyclesQuery = doc.querySelector('.absent-probe');
        const tempWrapperLeakedCalls = { ce: tempCeCalls, qs: tempQsCalls };

        let overrideCeCalls = 0;
        let overrideQsCalls = 0;
        doc.createElement = function overrideCe(this: Document, tagName: string) {
          overrideCeCalls += 1;
          return initialCe.call(this, tagName);
        } as typeof document.createElement;
        doc.querySelector = function overrideQs(this: Document, selector: string) {
          overrideQsCalls += 1;
          return initialQs.call(this, selector);
        } as typeof document.querySelector;

        doc.createElement('div');
        doc.querySelector('.override-check');
        const callsWhileActive = { ce: overrideCeCalls, qs: overrideQsCalls };

        // Clearing with undefined / null restores default native delegation.
        docRecord.createElement = undefined;
        docRecord.querySelector = null;

        const restoredTag = doc.createElement('span').tagName;
        const restoredHeadMatch = doc.querySelector('head') === container.querySelector('qiankun-head');
        const restoredQuery = doc.querySelector('.override-check');
        const callsAfterClear = { ce: overrideCeCalls, qs: overrideQsCalls };

        return {
          directCycleCeSame,
          directCycleQsSame,
          afterCyclesCeCached,
          afterCyclesQsCached,
          afterCyclesTag,
          afterCyclesQuery,
          tempWrapperLeakedCalls,
          callsWhileActive,
          restoredTag,
          restoredHeadMatch,
          restoredQuery,
          callsAfterClear,
        };
      } finally {
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      directCycleCeSame: true,
      directCycleQsSame: true,
      afterCyclesCeCached: true,
      afterCyclesQsCached: true,
      afterCyclesTag: 'P',
      afterCyclesQuery: null,
      tempWrapperLeakedCalls: { ce: 0, qs: 0 },
      callsWhileActive: { ce: 1, qs: 1 },
      restoredTag: 'SPAN',
      restoredHeadMatch: true,
      restoredQuery: null,
      callsAfterClear: { ce: 1, qs: 1 },
    });
  });

  test('throws native WebIDL TypeError on 0-arg calls and forwards 2-arg and 3+ arg calls verbatim', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const nativeCreateElement = document.createElement;
      const nativeQuerySelector = document.querySelector;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('doc-view-arity', { container });

      try {
        await controller.mount(container);
        const doc = controller.instance.globalThis.document;
        const ceUntyped = doc.createElement as unknown as (...args: unknown[]) => HTMLElement;
        const qsUntyped = doc.querySelector as unknown as (...args: unknown[]) => Element | null;

        let ceZeroArgErrorName: string | null = null;
        try {
          ceUntyped();
        } catch (error) {
          ceZeroArgErrorName = error instanceof TypeError ? error.name : String(error);
        }

        let qsZeroArgErrorName: string | null = null;
        try {
          qsUntyped();
        } catch (error) {
          qsZeroArgErrorName = error instanceof TypeError ? error.name : String(error);
        }

        // Verify real browser 2-arg ElementCreationOptions behavior matches native document.createElement.
        const nativeIsAttr = document.createElement('button', { is: 'x-demo-btn' }).getAttribute('is');
        const sandboxIsAttr = doc.createElement('button', { is: 'x-demo-btn' }).getAttribute('is');

        const ceCalls: Array<{ isNativeDocument: boolean; argc: number; args: unknown[] }> = [];
        document.createElement = function spyCreateElement(this: Document) {
          // eslint-disable-next-line prefer-rest-params
          const args = Array.from(arguments);
          ceCalls.push({ isNativeDocument: this === document, argc: args.length, args });
          return nativeCreateElement.call(this, args[0] as string, args[1] as ElementCreationOptions | undefined);
        } as typeof document.createElement;

        const qsCalls: Array<{ isNativeDocument: boolean; argc: number; args: unknown[] }> = [];
        document.querySelector = function spyQuerySelector(this: Document) {
          // eslint-disable-next-line prefer-rest-params
          const args = Array.from(arguments);
          qsCalls.push({ isNativeDocument: this === document, argc: args.length, args });
          return nativeQuerySelector.call(this, args[0] as string);
        } as typeof document.querySelector;

        const ceSpy = doc.createElement as unknown as (...args: unknown[]) => HTMLElement;
        const qsSpy = doc.querySelector as unknown as (...args: unknown[]) => Element | null;

        ceSpy('div', { is: 'x-two' });
        ceSpy('div', { is: 'x-four' }, 'extra-3', 'extra-4');

        qsSpy('.two', 'extra-2');
        qsSpy('.four', 'extra-2', 'extra-3', 'extra-4');

        return {
          ceZeroArgErrorName,
          qsZeroArgErrorName,
          isAttrMatchesNative: sandboxIsAttr === nativeIsAttr,
          ceCalls,
          qsCalls,
        };
      } finally {
        document.createElement = nativeCreateElement;
        document.querySelector = nativeQuerySelector;
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      ceZeroArgErrorName: 'TypeError',
      qsZeroArgErrorName: 'TypeError',
      isAttrMatchesNative: true,
      ceCalls: [
        { isNativeDocument: true, argc: 2, args: ['div', { is: 'x-two' }] },
        { isNativeDocument: true, argc: 4, args: ['div', { is: 'x-four' }, 'extra-3', 'extra-4'] },
      ],
      qsCalls: [
        { isNativeDocument: true, argc: 2, args: ['.two', 'extra-2'] },
        { isNativeDocument: true, argc: 4, args: ['.four', 'extra-2', 'extra-3', 'extra-4'] },
      ],
    });
  });
});

test.describe('rebindTarget2Fn isolation and proxyFunction invariants', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/sandbox-stylesheets.html');
  });

  test('isolates (target, receiver, fn) argument unwrapping across two concurrent sandboxes', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const originalScrollTo = Object.getOwnPropertyDescriptor(window, 'scrollTo');
      const containerA = document.createElement('div');
      const containerB = document.createElement('div');
      containerA.innerHTML = '<qiankun-head></qiankun-head>';
      containerB.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.append(containerA, containerB);

      const sandboxA = win.__SANDBOX_UNDER_TEST__.createSandbox('rebind-a', { container: containerA });
      const sandboxB = win.__SANDBOX_UNDER_TEST__.createSandbox('rebind-b', { container: containerB });

      try {
        await sandboxA.mount(containerA);
        await sandboxB.mount(containerB);

        const winA = sandboxA.instance.globalThis;
        const winB = sandboxB.instance.globalThis;
        const docA = winA.document;
        const docB = winB.document;

        // Real native Document WebIDL method (Node.prototype.contains): passes only when the proxy
        // unwraps its OWN document proxy to the native Document, and throws TypeError for another proxy.
        const docContainsCachedA = docA.contains === docA.contains;
        const docContainsCachedB = docB.contains === docB.contains;
        const docContainsDistinct = docA.contains !== docB.contains;
        const docAContainsSelf = docA.contains(docA);
        const docBContainsSelf = docB.contains(docB);

        let docAContainsDocBError: string | null = null;
        try {
          docA.contains(docB);
        } catch (error) {
          docAContainsDocBError = error instanceof TypeError ? error.name : String(error);
        }

        let docBContainsDocAError: string | null = null;
        try {
          docB.contains(docA);
        } catch (error) {
          docBContainsDocAError = error instanceof TypeError ? error.name : String(error);
        }

        // Concurrent window proxy receiver unwrapping on a prototype-less native global property.
        const probeHolder = {
          probe(this: unknown, ...args: unknown[]) {
            return {
              thisIsWindow: this === window,
              tags: args.map((arg) => {
                if (arg === window) return 'native-window';
                if (arg === winA) return 'proxy-a';
                if (arg === winB) return 'proxy-b';
                return String(arg);
              }),
            };
          },
        };
        const probeFn = probeHolder.probe;
        window.scrollTo = probeFn as unknown as typeof window.scrollTo;

        const fnA = winA.scrollTo as unknown as (...args: unknown[]) => { thisIsWindow: boolean; tags: string[] };
        const fnB = winB.scrollTo as unknown as (...args: unknown[]) => { thisIsWindow: boolean; tags: string[] };

        const winScrollCachedA = fnA === (winA.scrollTo as unknown);
        const winScrollCachedB = fnB === (winB.scrollTo as unknown);
        const winScrollDistinct = fnA !== fnB;

        const callA2Args = fnA(winA, winB);
        const callB2Args = fnB(winA, winB);
        const callA4Args = fnA('x', winA, 'y', winB);

        return {
          docContainsCachedA,
          docContainsCachedB,
          docContainsDistinct,
          docAContainsSelf,
          docBContainsSelf,
          docAContainsDocBError,
          docBContainsDocAError,
          winScrollCachedA,
          winScrollCachedB,
          winScrollDistinct,
          callA2Args,
          callB2Args,
          callA4Args,
        };
      } finally {
        if (originalScrollTo) {
          Object.defineProperty(window, 'scrollTo', originalScrollTo);
        }
        await sandboxA.dispose();
        await sandboxB.dispose();
        containerA.remove();
        containerB.remove();
      }
    });

    expect(result).toEqual({
      docContainsCachedA: true,
      docContainsCachedB: true,
      docContainsDistinct: true,
      docAContainsSelf: true,
      docBContainsSelf: true,
      docAContainsDocBError: 'TypeError',
      docBContainsDocAError: 'TypeError',
      winScrollCachedA: true,
      winScrollCachedB: true,
      winScrollDistinct: true,
      callA2Args: { thisIsWindow: true, tags: ['native-window', 'proxy-b'] },
      callB2Args: { thisIsWindow: true, tags: ['proxy-a', 'native-window'] },
      callA4Args: { thisIsWindow: true, tags: ['x', 'native-window', 'y', 'proxy-b'] },
    });
  });

  test('preserves .length === 0 on rebound native functions and respects dynamic fn.prototype mutations', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const originalScrollTo = Object.getOwnPropertyDescriptor(window, 'scrollTo');
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('rebind-length-ctor', { container });

      try {
        await controller.mount(container);
        const sandboxWin = controller.instance.globalThis;

        const atobLength = sandboxWin.atob.length;
        const atobDecoded = sandboxWin.atob('cWlhbmt1bg==');
        const atobCached = sandboxWin.atob === sandboxWin.atob;

        const setTimeoutLength = sandboxWin.setTimeout.length;
        const setTimeoutCached = sandboxWin.setTimeout === sandboxWin.setTimeout;
        const timerId = sandboxWin.setTimeout(() => undefined, 60_000);
        sandboxWin.clearTimeout(timerId);

        // Install a lowercase non-constructable function on a native global prop, warm the rebind
        // cache, then mutate its prototype to turn it into a constructor and verify `new` works.
        function dynamicWidget(this: { label?: string }, label: string) {
          if (new.target) {
            this.label = label;
            return this;
          }
          return this;
        }

        window.scrollTo = dynamicWidget as unknown as typeof window.scrollTo;

        const boundBeforeMutation = sandboxWin.scrollTo as unknown as (label: string) => unknown;
        const boundDistinctFromRaw = boundBeforeMutation !== (dynamicWidget as unknown);
        const boundLength = boundBeforeMutation.length;
        const boundCallThisIsWindow = boundBeforeMutation('plain-call') === window;
        const boundHitCache = (sandboxWin.scrollTo as unknown) === boundBeforeMutation;

        (dynamicWidget.prototype as Record<string, unknown>).render = function render(this: { label: string }) {
          return `widget:${this.label}`;
        };

        const CtorAfterMutation = sandboxWin.scrollTo as unknown as new (label: string) => {
          label: string;
          render(): string;
        };
        const returnedRawCtor = (CtorAfterMutation as unknown) === (dynamicWidget as unknown);
        const instance = new CtorAfterMutation('ok');
        const constructedProperly =
          instance instanceof dynamicWidget && instance.label === 'ok' && instance.render() === 'widget:ok';

        delete (dynamicWidget.prototype as Record<string, unknown>).render;
        const reboundAgainAfterDelete = (sandboxWin.scrollTo as unknown) === boundBeforeMutation;

        return {
          atobLength,
          atobDecoded,
          atobCached,
          setTimeoutLength,
          setTimeoutCached,
          boundDistinctFromRaw,
          boundLength,
          boundCallThisIsWindow,
          boundHitCache,
          returnedRawCtor,
          constructedProperly,
          reboundAgainAfterDelete,
        };
      } finally {
        if (originalScrollTo) {
          Object.defineProperty(window, 'scrollTo', originalScrollTo);
        }
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      atobLength: 0,
      atobDecoded: 'qiankun',
      atobCached: true,
      setTimeoutLength: 0,
      setTimeoutCached: true,
      boundDistinctFromRaw: true,
      boundLength: 0,
      boundCallThisIsWindow: true,
      boundHitCache: true,
      returnedRawCtor: true,
      constructedProperly: true,
      reboundAgainAfterDelete: true,
    });
  });
});

test.describe('isPropertyFrozen and membrane get fast path', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/sandbox-stylesheets.html');
  });

  test('returns externally frozen and non-configurable getter-only host properties without TypeError (#2015)', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('frozen-host-props', { container });

      try {
        await controller.mount(container);
        const sandboxWin = controller.instance.globalThis;

        const frozenDataFn = function frozenAlert() {
          return 'frozen-data';
        };
        const frozenGetterFn = function frozenConfirm() {
          return 'frozen-getter';
        };
        const lateFrozenFn = function latePrompt(this: unknown) {
          return this;
        };

        // 1. Pre-frozen non-configurable, non-writable data property on real window.
        Object.defineProperty(window, 'alert', {
          configurable: false,
          enumerable: true,
          writable: false,
          value: frozenDataFn,
        });

        // 2. Non-configurable getter-only property on real window (#2015).
        Object.defineProperty(window, 'confirm', {
          configurable: false,
          enumerable: true,
          get: () => frozenGetterFn,
        });

        // 3. Configurable property read first, then frozen externally on real window.
        window.prompt = lateFrozenFn as unknown as typeof window.prompt;

        const frozenDataExact = (sandboxWin.alert as unknown) === (frozenDataFn as unknown);
        const frozenGetterExact = (sandboxWin.confirm as unknown) === (frozenGetterFn as unknown);

        const promptBeforeFreeze = sandboxWin.prompt as unknown as () => unknown;
        const promptReboundBeforeFreeze =
          (promptBeforeFreeze as unknown) !== (lateFrozenFn as unknown) && promptBeforeFreeze() === window;

        Object.defineProperty(window, 'prompt', {
          configurable: false,
          enumerable: true,
          writable: false,
          value: lateFrozenFn,
        });

        const promptAfterFreezeExact = (sandboxWin.prompt as unknown) === (lateFrozenFn as unknown);

        return {
          frozenDataExact,
          frozenGetterExact,
          promptReboundBeforeFreeze,
          promptAfterFreezeExact,
        };
      } finally {
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      frozenDataExact: true,
      frozenGetterExact: true,
      promptReboundBeforeFreeze: true,
      promptAfterFreezeExact: true,
    });
  });

  test('handles Object.prototype keys (toString, constructor) cleanly without prototype-collision bugs', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('proto-keys-safety', { container });

      try {
        await controller.mount(container);
        const sandboxWin = controller.instance.globalThis;
        const sandboxDoc = sandboxWin.document;

        // Populate isPropertyFrozen's cache for `window` first so any Object.prototype collision
        // on the cache map would immediately surface on subsequent reads.
        Object.defineProperty(window, 'alert', {
          configurable: false,
          enumerable: true,
          writable: false,
          value: () => 'frozen',
        });
        void sandboxWin.alert;

        const winToStringType = typeof sandboxWin.toString;
        const winToStringValue = sandboxWin.toString();
        const winConstructorIsObject = sandboxWin.constructor === Object;
        const winHasOwnNonExistent = sandboxWin.hasOwnProperty('__nonexistent_key__');
        const winValueOfIsSelf = sandboxWin.valueOf() === sandboxWin;

        const docToStringType = typeof sandboxDoc.toString;
        const docToStringValue = sandboxDoc.toString();
        const docConstructorMatches = sandboxDoc.constructor === document.constructor;

        return {
          winToStringType,
          winToStringValue,
          winConstructorIsObject,
          winHasOwnNonExistent,
          winValueOfIsSelf,
          docToStringType,
          docToStringValue,
          docConstructorMatches,
        };
      } finally {
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      winToStringType: 'function',
      winToStringValue: '[object Window]',
      winConstructorIsObject: true,
      winHasOwnNonExistent: false,
      winValueOfIsSelf: true,
      docToStringType: 'function',
      docToStringValue: '[object HTMLDocument]',
      docConstructorMatches: true,
    });
  });

  test('tracks document.addEventListener, multi-listener cleanup, once/handleEvent/signal/capture, and rAF cancellation in Chromium', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const win = window as unknown as SandboxHarnessWindow;
      const container = document.createElement('div');
      container.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('browser-side-effects', { container });

      let hostDocCalls = 0;
      const hostDocListener = () => {
        hostDocCalls += 1;
      };
      document.addEventListener('se-browser-multi', hostDocListener);

      try {
        const sandboxWin = controller.instance.globalThis;
        const sandboxDoc = sandboxWin.document;

        // Bootstrap-phase document listener
        let bootDocCalls = 0;
        sandboxDoc.addEventListener('se-browser-boot', () => {
          bootDocCalls += 1;
        });

        await controller.mount(container);

        // Multiple mount-phase listeners on the same event type (regression for in-place splice bug)
        let docA = 0;
        let docB = 0;
        let docC = 0;
        sandboxDoc.addEventListener('se-browser-multi', () => {
          docA += 1;
        });
        sandboxDoc.addEventListener('se-browser-multi', () => {
          docB += 1;
        });
        sandboxDoc.addEventListener('se-browser-multi', () => {
          docC += 1;
        });

        // handleEvent object + once: true
        const objHandler = {
          calls: 0,
          handleEvent() {
            this.calls += 1;
          },
        };
        sandboxDoc.addEventListener('se-browser-once-obj', objHandler, { once: true });

        // AbortSignal cancellation & re-registration
        const ac = new AbortController();
        let signalCalls = 0;
        const signalFn = () => {
          signalCalls += 1;
        };
        sandboxDoc.addEventListener('se-browser-signal', signalFn, { signal: ac.signal });
        document.dispatchEvent(new Event('se-browser-signal'));
        ac.abort();
        document.dispatchEvent(new Event('se-browser-signal'));
        sandboxDoc.addEventListener('se-browser-signal', signalFn);
        document.dispatchEvent(new Event('se-browser-signal'));

        // Capture normalization: add with {} (capture: false), remove with omitted options
        let normCalls = 0;
        const normFn = () => {
          normCalls += 1;
        };
        sandboxDoc.addEventListener('se-browser-norm', normFn, {});
        document.dispatchEvent(new Event('se-browser-norm'));
        sandboxDoc.removeEventListener('se-browser-norm', normFn);
        document.dispatchEvent(new Event('se-browser-norm'));

        // Dispatch before unmount
        document.dispatchEvent(new Event('se-browser-boot'));
        document.dispatchEvent(new Event('se-browser-multi'));
        document.dispatchEvent(new Event('se-browser-once-obj'));
        document.dispatchEvent(new Event('se-browser-once-obj'));

        // Schedule a leaked rAF right before unmount and verify unmount cancels it before next frame
        let leakedRafFired = false;
        sandboxWin.requestAnimationFrame(() => {
          leakedRafFired = true;
        });

        // Overwrite sandbox removeEventListener to prove native cleanup is used
        (sandboxDoc as unknown as Record<string, unknown>).removeEventListener = () => {};

        await controller.unmount();

        // Wait two real animation frames via native rAF to verify cancelled sandbox rAF never fires
        await new Promise<void>((resolve) =>
          window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())),
        );

        document.dispatchEvent(new Event('se-browser-boot'));
        document.dispatchEvent(new Event('se-browser-multi'));
        document.dispatchEvent(new Event('se-browser-signal'));

        const countsWhileUnmounted = { bootDocCalls, docA, docB, docC, signalCalls, hostDocCalls, leakedRafFired };

        // Warm remount restores only the bootstrap document listener
        await controller.mount(container);
        document.dispatchEvent(new Event('se-browser-boot'));
        document.dispatchEvent(new Event('se-browser-multi'));

        return {
          countsWhileUnmounted,
          afterRemountBootDocCalls: bootDocCalls,
          afterRemountDocA: docA,
          afterRemountDocB: docB,
          afterRemountDocC: docC,
          afterRemountHostDocCalls: hostDocCalls,
          onceObjCalls: objHandler.calls,
          normCalls,
        };
      } finally {
        document.removeEventListener('se-browser-multi', hostDocListener);
        await controller.dispose();
        container.remove();
      }
    });

    expect(result).toEqual({
      countsWhileUnmounted: {
        bootDocCalls: 1,
        docA: 1,
        docB: 1,
        docC: 1,
        signalCalls: 2,
        hostDocCalls: 2,
        leakedRafFired: false,
      },
      afterRemountBootDocCalls: 2,
      afterRemountDocA: 1,
      afterRemountDocB: 1,
      afterRemountDocC: 1,
      afterRemountHostDocCalls: 3,
      onceObjCalls: 1,
      normCalls: 1,
    });
  });
});
