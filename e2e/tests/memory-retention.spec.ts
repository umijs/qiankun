import { type CDPSession } from '@playwright/test';
import { PORTS } from '../ports';
import { loadApp, unmountApp } from './helpers';
import { expect, type Page, test } from './test';

const SUB_CLASSIC_ORIGIN = `http://localhost:${PORTS['sub-classic']}`;

async function forceDeterministicGC(page: Page, cdp: CDPSession): Promise<void> {
  // Exit the current microtask turn & V8 WeakRef KeptObjects cycle, then collect across V8 <-> Blink Oilpan.
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  await cdp.send('HeapProfiler.collectGarbage');
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  await cdp.send('HeapProfiler.collectGarbage');
}

async function expectCollected<T>(
  page: Page,
  cdp: CDPSession,
  readRetained: () => Promise<T>,
  expected: T,
): Promise<void> {
  await expect
    .poll(
      async () => {
        await forceDeterministicGC(page, cdp);
        return readRetained();
      },
      { timeout: 5000, intervals: [50, 100, 200] },
    )
    .toEqual(expected);
}

async function getRequestCount(page: Page, origin: string, path: string): Promise<number> {
  const res = await page.request.get(`${origin}/__e2e__/request-count?path=${encodeURIComponent(path)}`);
  expect(res.ok()).toBe(true);
  const body = (await res.json()) as { count: number };
  return body.count;
}

async function resetRequestCount(page: Page, origin: string, path: string): Promise<void> {
  const res = await page.request.get(`${origin}/__e2e__/reset-request-count?path=${encodeURIComponent(path)}`);
  expect(res.status()).toBe(204);
}

test.describe('memory & resource retention (shared + loader)', () => {
  test('skips nomodule / nomodule defer scripts, avoids stalling load, and releases syntax-error script listeners & blobs', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const liveBlobs = new Set<string>();
      const rawCreate = URL.createObjectURL.bind(URL);
      const rawRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = ((obj: Blob | MediaSource) => {
        const url = rawCreate(obj);
        liveBlobs.add(url);
        return url;
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string) => {
        liveBlobs.delete(url);
        return rawRevoke(url);
      }) as typeof URL.revokeObjectURL;

      let activeBeforeExecuteListeners = 0;
      const rawAdd = window.addEventListener.bind(window);
      const rawRemove = window.removeEventListener.bind(window);
      const tracked = new Set<EventListenerOrEventListenerObject>();
      window.addEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions,
      ) => {
        if (type === 'q:bse' && !tracked.has(listener)) {
          tracked.add(listener);
          activeBeforeExecuteListeners += 1;
        }
        return rawAdd(type, listener, options);
      }) as typeof window.addEventListener;
      window.removeEventListener = ((
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions,
      ) => {
        if (type === 'q:bse' && tracked.delete(listener)) {
          activeBeforeExecuteListeners -= 1;
        }
        return rawRemove(type, listener, options);
      }) as typeof window.removeEventListener;

      Object.assign(window, {
        __E2E_RESOURCES__: {
          liveBlobCount: () => liveBlobs.size,
          activeBeforeExecuteListeners: () => activeBeforeExecuteListeners,
        },
      });
    });

    await resetRequestCount(page, SUB_CLASSIC_ORIGIN, '/nomodule-probe.js');
    await resetRequestCount(page, SUB_CLASSIC_ORIGIN, '/nomodule-defer-probe.js');

    await page.goto('/');
    // loadTimeout catches `<script nomodule defer>` stalling the loader's deferScriptExecutions gate
    await loadApp(page, 'sub-classic-edge-scripts', { loadTimeout: 3000 }, 'edge');
    await expect(page.locator('#container-edge [data-testid="classic-title"]')).toHaveText('classic mounted');

    // Legacy nomodule scripts must never be fetched or executed in a modern browser
    expect(await getRequestCount(page, SUB_CLASSIC_ORIGIN, '/nomodule-probe.js')).toBe(0);
    expect(await getRequestCount(page, SUB_CLASSIC_ORIGIN, '/nomodule-defer-probe.js')).toBe(0);

    // Neither nomodule nor SyntaxError scripts may leak q:bse listeners or blob URLs
    const resourcesWhileMounted = await page.evaluate(() => {
      const api = (
        window as unknown as {
          __E2E_RESOURCES__: { liveBlobCount(): number; activeBeforeExecuteListeners(): number };
        }
      ).__E2E_RESOURCES__;
      return {
        liveBlobs: api.liveBlobCount(),
        qbseListeners: api.activeBeforeExecuteListeners(),
      };
    });
    expect(resourcesWhileMounted.qbseListeners).toBe(0);
    expect(resourcesWhileMounted.liveBlobs).toBe(0);

    await unmountApp(page, 'edge');
    await page.evaluate(() => window.__E2E__.unload('edge'));
    const liveBlobsAfterUnload = await page.evaluate(() =>
      (window as unknown as { __E2E_RESOURCES__: { liveBlobCount(): number } }).__E2E_RESOURCES__.liveBlobCount(),
    );
    expect(liveBlobsAfterUnload).toBe(0);
  });

  test('revokes ephemeral blob URLs for dynamic inline ESM modules after evaluation', async ({ page }) => {
    await page.addInitScript(() => {
      const liveBlobs = new Set<string>();
      const rawCreate = URL.createObjectURL.bind(URL);
      const rawRevoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = ((obj: Blob | MediaSource) => {
        const url = rawCreate(obj);
        liveBlobs.add(url);
        return url;
      }) as typeof URL.createObjectURL;
      URL.revokeObjectURL = ((url: string) => {
        liveBlobs.delete(url);
        return rawRevoke(url);
      }) as typeof URL.revokeObjectURL;
      Object.assign(window, {
        __E2E_BLOBS__: { liveCount: () => liveBlobs.size },
      });
    });

    await page.goto('/');
    await loadApp(page, 'sub-esm', undefined, 'esm-inline');
    await expect(page.locator('#container-esm-inline [data-testid="esm-title"]')).toHaveText('esm mounted');

    // First click loads dynamic-module.js (cached external module) + inline modules
    await page.locator('#container-esm-inline [data-testid="esm-append-dynamic-module"]').click();
    await expect(page.locator('#container-esm-inline [data-testid="esm-dynamic-inline"]')).toHaveCount(1);
    await expect(page.locator('#container-esm-inline [data-testid="esm-dynamic-inline-error"]')).toHaveCount(1);

    const baselineBlobs = await page.evaluate(() =>
      (window as unknown as { __E2E_BLOBS__: { liveCount(): number } }).__E2E_BLOBS__.liveCount(),
    );

    // Repeated dynamic inline modules must not grow live Blob URLs while mounted
    for (let i = 2; i <= 5; i++) {
      await page.locator('#container-esm-inline [data-testid="esm-append-dynamic-module"]').click();
      await expect(page.locator('#container-esm-inline [data-testid="esm-dynamic-inline"]')).toHaveCount(i);
      await expect(page.locator('#container-esm-inline [data-testid="esm-dynamic-inline-error"]')).toHaveCount(i);
    }

    const afterRepeatedInlineBlobs = await page.evaluate(() =>
      (window as unknown as { __E2E_BLOBS__: { liveCount(): number } }).__E2E_BLOBS__.liveCount(),
    );
    expect(afterRepeatedInlineBlobs).toBe(baselineBlobs);
  });

  test('releases removed initial DOM while mounted (writableDOM) and detached qiankun-head across warm ESM unmount', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium CDP HeapProfiler.collectGarbage for deterministic WeakRef GC');

    const cdp = await page.context().newCDPSession(page);
    await page.goto('/');

    // 1. H3: mounted classic app with <link rel="stylesheet"> removes an initially-parsed DOM subtree
    await loadApp(page, 'sub-classic', undefined, 'h3-classic');
    await expect(page.locator('#container-h3-classic [data-testid="classic-title"]')).toHaveText('classic mounted');

    await page.evaluate(() => {
      const root = document.querySelector('#container-h3-classic #classic-root');
      if (!root) throw new Error('missing #classic-root');
      (window as unknown as { __H3_REF__?: WeakRef<Element> }).__H3_REF__ = new WeakRef(root);
      root.remove();
    });

    await expectCollected(
      page,
      cdp,
      () =>
        page.evaluate(() => (window as unknown as { __H3_REF__?: WeakRef<Element> }).__H3_REF__?.deref() !== undefined),
      false,
    );

    // 2. M2: warm-unmounted ESM app must not pin its detached initial <qiankun-head> via moduleScriptTasks
    await loadApp(page, 'sub-esm', undefined, 'm2-esm');
    await expect(page.locator('#container-m2-esm [data-testid="esm-title"]')).toHaveText('esm mounted');

    await page.evaluate(() => {
      const head = document.querySelector('#container-m2-esm qiankun-head');
      if (!head) throw new Error('missing qiankun-head');
      (window as unknown as { __M2_HEAD_REF__?: WeakRef<Element> }).__M2_HEAD_REF__ = new WeakRef(head);
    });

    await unmountApp(page, 'm2-esm');
    await expectCollected(
      page,
      cdp,
      () =>
        page.evaluate(
          () => (window as unknown as { __M2_HEAD_REF__?: WeakRef<Element> }).__M2_HEAD_REF__?.deref() !== undefined,
        ),
      false,
    );
  });
});

test.describe('memory & side-effect cleanup (sandbox events, timers, membrane)', () => {
  test('removes all same-type window listeners on unmount and handles passive, once, handleEvent, and AbortSignal', async ({
    page,
  }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (err) => pageErrors.push(err));

    await page.goto('/');
    const mountedResult = await page.evaluate(async () => {
      const probe = {
        multi: [] as number[],
        onceRemoved: 0,
        passiveReadded: 0,
        objOnce: 0,
        signalReadded: 0,
      };
      (window as unknown as { __LISTENER_PROBE__?: typeof probe }).__LISTENER_PROBE__ = probe;
      await window.__E2E__.load('sub-classic', undefined, 'listener-probe', { listenerProbe: probe });

      window.dispatchEvent(new CustomEvent('qiankun:e2e-once'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-passive'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-obj-once'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-obj-once'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-signal'));

      return { ...probe, multi: [...probe.multi] };
    });

    expect(pageErrors).toEqual([]);
    expect(mountedResult.onceRemoved).toBe(0);
    expect(mountedResult.passiveReadded).toBe(1);
    expect(mountedResult.objOnce).toBe(1);
    expect(mountedResult.signalReadded).toBe(1);

    await unmountApp(page, 'listener-probe');

    const afterUnmountResult = await page.evaluate(() => {
      const probe = (
        window as unknown as {
          __LISTENER_PROBE__: {
            multi: number[];
            onceRemoved: number;
            passiveReadded: number;
            objOnce: number;
            signalReadded: number;
          };
        }
      ).__LISTENER_PROBE__;
      window.dispatchEvent(new CustomEvent('qiankun:e2e-multi'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-passive'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-signal'));
      return {
        multi: [...probe.multi],
        passiveReadded: probe.passiveReadded,
        signalReadded: probe.signalReadded,
      };
    });

    // H1: all 4 same-type listeners must be detached on unmount (not just indices 0 and 2)
    expect(afterUnmountResult.multi).toEqual([]);
    expect(afterUnmountResult.passiveReadded).toBe(1);
    expect(afterUnmountResult.signalReadded).toBe(1);
  });

  test('reclaims bare ESM addEventListener, setInterval, setTimeout, and rAF across initial mount and warm remount', async ({
    page,
  }) => {
    await page.clock.install();
    await page.goto('/');

    const probeWhileMounted = await page.evaluate(async () => {
      const probe = {
        bareEvents: 0,
        bareIntervals: 0,
        bareTimeouts: 0,
        bareRafs: 0,
        lazyEvents: 0,
        lazyIntervals: 0,
      };
      (window as unknown as { __ESM_PROBE__?: typeof probe }).__ESM_PROBE__ = probe;
      await window.__E2E__.load('sub-esm', undefined, 'esm-side-effects', { memoryProbe: probe });
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-bare'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-lazy'));
      return { ...probe };
    });
    expect(probeWhileMounted.bareEvents).toBe(1);
    expect(probeWhileMounted.lazyEvents).toBe(1);

    // Advance fake clock while mounted to confirm timers are genuinely active
    await page.clock.runFor(120);
    const activeSnapshot = await page.evaluate(() => ({
      ...(window as unknown as { __ESM_PROBE__: Record<string, number> }).__ESM_PROBE__,
    }));
    expect(activeSnapshot.bareIntervals).toBeGreaterThanOrEqual(2);
    expect(activeSnapshot.bareTimeouts).toBeGreaterThanOrEqual(2);
    expect(activeSnapshot.bareRafs).toBeGreaterThanOrEqual(1);
    expect(activeSnapshot.lazyIntervals).toBeGreaterThanOrEqual(2);

    // First unmount: static + lazy ESM bare listeners and timers must stop completely
    await unmountApp(page, 'esm-side-effects');
    const afterFirstUnmountBeforeTick = await page.evaluate(() => ({
      ...(window as unknown as { __ESM_PROBE__: Record<string, number> }).__ESM_PROBE__,
    }));
    await page.clock.runFor(200);
    const afterFirstUnmount = await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-bare'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-lazy'));
      return { ...(window as unknown as { __ESM_PROBE__: Record<string, number> }).__ESM_PROBE__ };
    });
    expect(afterFirstUnmount).toEqual(afterFirstUnmountBeforeTick);

    // Warm remount (reuses already-evaluated static + lazy ESM modules) -> second unmount
    await page.evaluate(() => window.__E2E__.remount('esm-side-effects'));
    await page.clock.runFor(120);
    const duringRemount = await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-bare'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-lazy'));
      return { ...(window as unknown as { __ESM_PROBE__: Record<string, number> }).__ESM_PROBE__ };
    });
    expect(duringRemount.bareEvents).toBe(afterFirstUnmount.bareEvents + 1);
    expect(duringRemount.lazyEvents).toBe(afterFirstUnmount.lazyEvents + 1);
    expect(duringRemount.lazyIntervals).toBeGreaterThan(afterFirstUnmount.lazyIntervals);

    await unmountApp(page, 'esm-side-effects');
    const afterSecondUnmountBeforeTick = await page.evaluate(() => ({
      ...(window as unknown as { __ESM_PROBE__: Record<string, number> }).__ESM_PROBE__,
    }));
    await page.clock.runFor(200);
    const afterSecondUnmount = await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-bare'));
      window.dispatchEvent(new CustomEvent('qiankun:e2e-esm-lazy'));
      return { ...(window as unknown as { __ESM_PROBE__: Record<string, number> }).__ESM_PROBE__ };
    });
    expect(afterSecondUnmount).toEqual(afterSecondUnmountBeforeTick);
  });

  test('releases sandbox globals even when an ESM module retains window.hasOwnProperty in Browser Module Map', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium CDP HeapProfiler.collectGarbage for deterministic WeakRef GC');

    const cdp = await page.context().newCDPSession(page);
    await page.goto('/');

    await page.evaluate(async () => {
      await window.__E2E__.load('sub-esm', undefined, 'has-own-leak', {
        captureHasOwn: true,
        onStateCreated: (dunderState: object, plainState: object) => {
          const host = window as unknown as {
            __HAS_OWN_DUNDER_REF__?: WeakRef<object>;
            __HAS_OWN_PLAIN_REF__?: WeakRef<object>;
          };
          host.__HAS_OWN_DUNDER_REF__ = new WeakRef(dunderState);
          host.__HAS_OWN_PLAIN_REF__ = new WeakRef(plainState);
        },
      });
    });

    await page.evaluate(async () => {
      await window.__E2E__.unload('has-own-leak');
      window.__E2E__.resetContainer('has-own-leak');
    });

    await forceDeterministicGC(page, cdp);
    const retained = await page.evaluate(() => {
      const host = window as unknown as {
        __HAS_OWN_DUNDER_REF__?: WeakRef<object>;
        __HAS_OWN_PLAIN_REF__?: WeakRef<object>;
      };
      return {
        dunder: host.__HAS_OWN_DUNDER_REF__?.deref() !== undefined,
        plain: host.__HAS_OWN_PLAIN_REF__?.deref() !== undefined,
      };
    });
    expect(retained).toEqual({ dunder: false, plain: false });
  });
});

test.describe('memory & lifecycle cleanup (loadApp, loadMicroApp, single-spa)', () => {
  test('releases broken parcels from rootParcels across bootstrap/mount/update/unmount failures and recovers from sync mountRootParcel throws', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium CDP HeapProfiler.collectGarbage for deterministic WeakRef GC');

    const cdp = await page.context().newCDPSession(page);
    await page.goto('/');

    const syncRecovery = await page.evaluate(async () => {
      const api = window.__E2E__ as unknown as {
        loadMicroApp: (app: Record<string, unknown>) => {
          mountPromise: Promise<unknown>;
          unmount: () => Promise<unknown>;
          update?: (props: Record<string, unknown>) => Promise<unknown>;
          unload: () => Promise<unknown>;
        };
        unloadMicroApp: (name: string) => Promise<void>;
        entries: Record<string, string>;
      };
      const markerRefs: Array<WeakRef<object>> = [];

      const runFailingCase = async (
        name: string,
        entry: string,
        mode: 'bootstrap' | 'mount' | 'update' | 'unmount',
      ) => {
        const container = document.createElement('div');
        document.getElementById('containers')!.appendChild(container);
        const marker = { mode, payload: new Uint8Array(4096) };
        markerRefs.push(new WeakRef(marker));
        const app = api.loadMicroApp({
          name,
          entry,
          container,
          props: {
            behavior: mode === 'mount' ? 'mount-error' : mode === 'unmount' ? 'unmount-error' : 'ok',
            marker,
          },
        });
        if (mode === 'bootstrap' || mode === 'mount') {
          await app.mountPromise.catch(() => undefined);
        } else if (mode === 'update') {
          await app.mountPromise;
          await app.update?.({ behavior: 'update-error', marker }).catch(() => undefined);
        } else if (mode === 'unmount') {
          await app.mountPromise;
          await app.unmount().catch(() => undefined);
        }
        await api.unloadMicroApp(name).catch(() => undefined);
        container.remove();
      };

      await runFailingCase('fail-bootstrap', `${api.entries['sub-misbehaving']}?fail=bootstrap`, 'bootstrap');
      await runFailingCase('fail-mount', api.entries['sub-misbehaving'], 'mount');
      await runFailingCase('fail-update', api.entries['sub-misbehaving'], 'update');
      await runFailingCase('fail-unmount', api.entries['sub-misbehaving'], 'unmount');

      (window as unknown as { __BROKEN_PARCEL_REFS__?: Array<WeakRef<object>> }).__BROKEN_PARCEL_REFS__ = markerRefs;

      // Omitted-4: sync mountRootParcel throw (e.g. props overriding domElement to undefined) must not wedge container
      const sharedContainer = document.createElement('div');
      document.getElementById('containers')!.appendChild(sharedContainer);
      let syncThrew = false;
      try {
        api.loadMicroApp({
          name: 'sync-throw-app',
          entry: api.entries['sub-classic'],
          container: sharedContainer,
          props: { domElement: undefined },
        });
      } catch {
        syncThrew = true;
      }

      const recoveryApp = api.loadMicroApp({
        name: 'sync-throw-app',
        entry: api.entries['sub-classic'],
        container: sharedContainer,
      });
      const recovered = await Promise.race([
        recoveryApp.mountPromise.then(() => 'mounted'),
        new Promise<string>((resolve) => setTimeout(() => resolve('wedged'), 2000)),
      ]);
      await api.unloadMicroApp('sync-throw-app').catch(() => undefined);
      sharedContainer.remove();
      return { syncThrew, recovered };
    });

    expect(syncRecovery).toEqual({ syncThrew: true, recovered: 'mounted' });

    await expectCollected(
      page,
      cdp,
      () =>
        page.evaluate(() => {
          const refs = (window as unknown as { __BROKEN_PARCEL_REFS__?: Array<WeakRef<object>> })
            .__BROKEN_PARCEL_REFS__!;
          return refs.filter((ref) => ref.deref() !== undefined).length;
        }),
      0,
    );
  });

  test('releases detached containers across 10 fresh-container warm remounts and calls the current mount loader', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium CDP HeapProfiler.collectGarbage for deterministic WeakRef GC');

    const cdp = await page.context().newCDPSession(page);
    await page.goto('/');

    const loaderCalls = await page.evaluate(async () => {
      const api = window.__E2E__ as unknown as {
        loadMicroApp: (app: Record<string, unknown>) => {
          mountPromise: Promise<unknown>;
          unmount: () => Promise<unknown>;
        };
        entries: Record<string, string>;
      };
      const containerRefs: Array<WeakRef<HTMLElement>> = [];
      const perCycleLoaderCalls: Array<{ cycle: number; states: boolean[] }> = [];

      for (let i = 0; i < 10; i += 1) {
        const container = document.createElement('div');
        container.dataset.cycle = String(i);
        document.getElementById('containers')!.appendChild(container);
        const states: boolean[] = [];
        perCycleLoaderCalls.push({ cycle: i, states });
        const app = api.loadMicroApp({
          name: 'warm-container-gc',
          entry: api.entries['sub-classic'],
          container,
          loader: (loading: boolean) => {
            states.push(loading);
          },
        });
        await app.mountPromise;
        await app.unmount();
        container.remove();
        containerRefs.push(new WeakRef(container));
      }

      (window as unknown as { __WARM_CONTAINER_REFS__?: Array<WeakRef<HTMLElement>> }).__WARM_CONTAINER_REFS__ =
        containerRefs;
      return perCycleLoaderCalls;
    });

    // Omitted-9: every cycle's own loader must receive [true, false], not cycle 0's loader 10 times.
    for (const entry of loaderCalls) {
      expect(entry.states, `cycle ${entry.cycle} loader calls`).toEqual([true, false]);
    }

    await expectCollected(
      page,
      cdp,
      () =>
        page.evaluate(() => {
          const refs = (window as unknown as { __WARM_CONTAINER_REFS__?: Array<WeakRef<HTMLElement>> })
            .__WARM_CONTAINER_REFS__!;
          return refs.filter((ref) => ref.deref() !== undefined).length;
        }),
      0,
    );

    await page.evaluate(async () => {
      await (window.__E2E__ as unknown as { unloadMicroApp: (name: string) => Promise<void> }).unloadMicroApp(
        'warm-container-gc',
      );
    });
  });

  test('strips link[rel=modulepreload] on warm ESM remount so preload hints are not re-injected', async ({ page }) => {
    await page.goto('/');
    await loadApp(page, 'sub-esm-preload');
    await expect(page.getByTestId('esm-preload-marker')).toBeVisible();

    await unmountApp(page, 'sub-esm-preload');
    await page.evaluate(async () => {
      await window.__E2E__.remount('sub-esm-preload');
    });
    await expect(page.getByTestId('esm-preload-marker')).toBeVisible();

    const preloadLinkCount = await page.evaluate(
      () =>
        document.querySelectorAll(
          '#container-sub-esm-preload qiankun-head link[rel="preload"], #container-sub-esm-preload qiankun-head link[rel="modulepreload"]',
        ).length,
    );
    expect(preloadLinkCount).toBe(0);
  });
});
