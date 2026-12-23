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
