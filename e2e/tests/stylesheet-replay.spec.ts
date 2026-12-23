import { type CDPSession } from '@playwright/test';
import { expect, type Page, test } from './test';

const ANCHOR_COLOR = 'rgb(10, 20, 30)';
const INSERTED_COLOR = 'rgb(40, 50, 60)';
const FALLBACK_BACKGROUND = 'rgb(1, 2, 3)';
const CONTAINER_HTML = '<qiankun-head></qiankun-head><p class="probe">probe</p>';

type SandboxController = {
  mount(container?: HTMLElement): Promise<void>;
  unmount(): Promise<void>;
  dispose(): Promise<void>;
};
type SandboxStylesheetsWindow = Window & {
  __SANDBOX_UNDER_TEST__: {
    createSandbox(
      appName: string,
      options: { container: HTMLElement; nodeTransformer: <T extends Node>(node: T) => T; fetch: typeof fetch },
    ): SandboxController;
  };
  __SANDBOX_APPS__?: Record<string, { container: HTMLElement; controller: SandboxController }>;
};

/** Mount a sandbox into a fresh container, which the later steps find by the app name. */
async function mountApp(page: Page, name: string) {
  await page.evaluate(
    async ({ name, html }) => {
      const win = window as unknown as SandboxStylesheetsWindow;
      const container = document.createElement('div');
      container.dataset.app = name;
      container.innerHTML = html;
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox(name, {
        container,
        nodeTransformer: (node) => node,
        fetch: window.fetch.bind(window),
      });
      await controller.mount(container);
      (win.__SANDBOX_APPS__ ??= {})[name] = { container, controller };
    },
    { name, html: CONTAINER_HTML },
  );
}

/** Unmount, clear (and attach) the container between the mounts as the host does, and mount again. */
async function remount(page: Page, name: string) {
  await page.evaluate(
    async ({ name, html }) => {
      const { container, controller } = (window as unknown as SandboxStylesheetsWindow).__SANDBOX_APPS__![name];
      await controller.unmount();
      container.innerHTML = html;
      document.body.appendChild(container);
      await controller.mount(container);
    },
    { name, html: CONTAINER_HTML },
  );
}

async function appendLink(page: Page, name: string, color: string) {
  await page.evaluate(
    ({ name, color }) => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `data:text/css,${encodeURIComponent(`.probe { color: ${color}; }`)}`;
      document.querySelector(`[data-app="${name}"] qiankun-head`)!.appendChild(link);
    },
    { name, color },
  );
}

test.describe('dynamic stylesheets replayed across remounts (real browser)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/sandbox-stylesheets.html');
  });

  test('a style inserted before a replayed link keeps losing to it, until the link is removed', async ({ page }) => {
    const name = 'replayed-link';
    const probe = page.locator(`[data-app="${name}"] .probe`);
    await mountApp(page, name);
    await appendLink(page, name, ANCHOR_COLOR);
    await expect(probe).toHaveCSS('color', ANCHOR_COLOR);
    // the remount replays the link as a clone
    await remount(page, name);

    await page.evaluate(
      ({ name, color }) => {
        const style = document.createElement('style');
        style.textContent = `.probe { color: ${color}; }`;
        document.querySelector(`[data-app="${name}"] qiankun-head link`)!.insertAdjacentElement('beforebegin', style);
      },
      { name, color: INSERTED_COLOR },
    );
    // both rules are equally specific, so the link following the style wins
    await expect(probe).toHaveCSS('color', ANCHOR_COLOR);
    for (let round = 0; round < 2; round += 1) {
      await remount(page, name);
      await expect(probe).toHaveCSS('color', ANCHOR_COLOR);
    }

    await page.evaluate((name) => {
      const head = document.querySelector(`[data-app="${name}"] qiankun-head`)!;
      head.removeChild(head.querySelector('link')!);
    }, name);
    await expect(probe).toHaveCSS('color', INSERTED_COLOR);
    await remount(page, name);
    await expect(probe).toHaveCSS('color', INSERTED_COLOR);
    await expect(page.locator(`[data-app="${name}"] link`)).toHaveCount(0);
  });

  test('a replayed link survives a removal the DOM rejects', async ({ page }) => {
    const name = 'rejected-removal';
    const replayedLink = page.locator(`[data-app="${name}"] qiankun-head link`);
    await mountApp(page, name);
    await appendLink(page, name, ANCHOR_COLOR);
    await remount(page, name);

    const removalError = await page.evaluate((name) => {
      const container = document.querySelector<HTMLElement>(`[data-app="${name}"]`)!;
      try {
        // the replayed link is a child of the head, not of the container
        container.removeChild(container.querySelector('qiankun-head link')!);
        return null;
      } catch (error) {
        return (error as DOMException).name;
      }
    }, name);
    expect(removalError).toBe('NotFoundError');
    await expect(replayedLink).toHaveCount(1);

    await remount(page, name);
    await expect(replayedLink).toHaveCount(1);
    await expect(page.locator(`[data-app="${name}"] .probe`)).toHaveCSS('color', ANCHOR_COLOR);
  });

  test('a replayed link moved into another sandbox is replayed by that sandbox only', async ({ page }) => {
    await mountApp(page, 'link-owner');
    await mountApp(page, 'link-receiver');
    await appendLink(page, 'link-owner', ANCHOR_COLOR);
    await remount(page, 'link-owner');

    await page.evaluate(() => {
      const replayedLink = document.querySelector('[data-app="link-owner"] qiankun-head link')!;
      document.querySelector('[data-app="link-receiver"] qiankun-head')!.appendChild(replayedLink);
    });
    await remount(page, 'link-owner');
    await remount(page, 'link-receiver');

    await expect(page.locator('[data-app="link-owner"] link')).toHaveCount(0);
    await expect(page.locator('[data-app="link-receiver"] qiankun-head link')).toHaveCount(1);
    await expect(page.locator('[data-app="link-receiver"] .probe')).toHaveCSS('color', ANCHOR_COLOR);
  });

  for (const reconnected of [false, true]) {
    test(`a style inserted into a ${reconnected ? 'reconnected' : 'detached'} head keeps its place past a document fallback`, async ({
      page,
    }) => {
      const name = 'detached-head';
      const probe = page.locator(`[data-app="${name}"] .probe`);
      await mountApp(page, name);

      await page.evaluate(
        ({ name, reconnected, anchorColor, insertedColor, fallbackBackground }) => {
          const container = document.querySelector<HTMLElement>(`[data-app="${name}"]`)!;
          const head = container.querySelector('qiankun-head')!;
          const style = (cssText: string) => {
            const element = document.createElement('style');
            element.textContent = cssText;
            return element;
          };
          const anchor = style(`.probe { color: ${anchorColor}; }`);
          head.appendChild(anchor);
          // the host detaches the container while the app keeps inserting stylesheets
          container.remove();
          head.appendChild(style(`.probe { background-color: ${fallbackBackground}; }`));
          // the host may attach the container again before the app positions the next stylesheet
          if (reconnected) document.body.appendChild(container);
          anchor.insertAdjacentElement('beforebegin', style(`.probe { color: ${insertedColor}; }`));
        },
        {
          name,
          reconnected,
          anchorColor: ANCHOR_COLOR,
          insertedColor: INSERTED_COLOR,
          fallbackBackground: FALLBACK_BACKGROUND,
        },
      );
      if (reconnected) await expect(probe).toHaveCSS('color', ANCHOR_COLOR);
      await remount(page, name);

      await expect(page.locator(`[data-app="${name}"] qiankun-head style`)).toHaveCount(3);
      await expect(probe).toHaveCSS('color', ANCHOR_COLOR);
      await expect(probe).toHaveCSS('background-color', FALLBACK_BACKGROUND);
    });
  }

  test('does not resurrect dynamic styles removed via remove(), replaceWith(), replaceChild(), or innerHTML wipe', async ({
    page,
  }) => {
    const name = 'modern-removals';
    await mountApp(page, name);

    // Append 5 styles: keep 1, remove 3 via remove()/replaceWith()/replaceChild(), and test innerHTML wipe on a second round.
    await page.evaluate((appName) => {
      const head = document.querySelector(`[data-app="${appName}"] qiankun-head`)!;
      const makeStyle = (id: string, css: string) => {
        const s = document.createElement('style');
        s.dataset.id = id;
        s.textContent = css;
        return s;
      };
      const survivor = makeStyle('survivor', '.probe { color: rgb(11, 22, 33); }');
      const viaRemove = makeStyle('via-remove', '.probe { color: rgb(200, 0, 0); }');
      const viaReplaceWith = makeStyle('via-replace-with', '.probe { background-color: rgb(200, 0, 0); }');
      const viaReplaceChild = makeStyle('via-replace-child', '.probe { border-color: rgb(200, 0, 0); }');

      head.appendChild(survivor);
      head.appendChild(viaRemove);
      head.appendChild(viaReplaceWith);
      head.appendChild(viaReplaceChild);

      // Remove via modern DOM APIs that bypass Node.prototype.removeChild
      viaRemove.remove();
      viaReplaceWith.replaceWith(document.createComment('replaced'));
      head.replaceChild(document.createComment('replaced-child'), viaReplaceChild);
    }, name);

    // Also test a replayed <link> removed via link.remove()
    await appendLink(page, name, ANCHOR_COLOR);
    await remount(page, name);

    // Only survivor style + replayed link should exist; the 3 removed styles must not resurrect.
    await expect(page.locator(`[data-app="${name}"] qiankun-head style`)).toHaveCount(1);
    await expect(page.locator(`[data-app="${name}"] qiankun-head style[data-id="survivor"]`)).toHaveCount(1);
    await expect(page.locator(`[data-app="${name}"] qiankun-head link`)).toHaveCount(1);

    // Now remove the replayed link via .remove() and clear head via innerHTML = ''
    await page.evaluate((appName) => {
      const head = document.querySelector(`[data-app="${appName}"] qiankun-head`)!;
      head.querySelector('link')!.remove();
      head.innerHTML = '';
    }, name);

    await remount(page, name);
    await expect(page.locator(`[data-app="${name}"] qiankun-head style`)).toHaveCount(0);
    await expect(page.locator(`[data-app="${name}"] qiankun-head link`)).toHaveCount(0);
  });

  test('cleans up detached-container fallback styles and scripts appended to host document on unmount and dispose', async ({
    page,
  }) => {
    const name = 'detached-fallback-cleanup';
    await mountApp(page, name);

    await page.evaluate((appName) => {
      const container = document.querySelector<HTMLElement>(`[data-app="${appName}"]`)!;
      const head = container.querySelector('qiankun-head')!;
      container.remove();

      const fallbackStyle = document.createElement('style');
      fallbackStyle.dataset.e2eFallback = 'style';
      fallbackStyle.textContent = 'body { outline: 1px solid rgb(9, 8, 7); }';
      head.appendChild(fallbackStyle);

      const fallbackScript = document.createElement('script');
      fallbackScript.dataset.e2eFallback = 'script';
      fallbackScript.textContent = 'window.__E2E_FALLBACK_SCRIPT_RAN__ = true;';
      head.appendChild(fallbackScript);
    }, name);

    // While mounted in a detached container, fallback nodes landed in host document.head
    await expect(page.locator('head style[data-e2e-fallback="style"]')).toHaveCount(1);
    await expect(page.locator('head script[data-e2e-fallback="script"]')).toHaveCount(1);

    // Unmounting must remove those fallback nodes from the host document so they do not leak globally.
    await page.evaluate(async (appName) => {
      const { controller } = (window as unknown as SandboxStylesheetsWindow).__SANDBOX_APPS__![appName];
      await controller.unmount();
    }, name);

    await expect(page.locator('head style[data-e2e-fallback="style"]')).toHaveCount(0);
    await expect(page.locator('head script[data-e2e-fallback="script"]')).toHaveCount(0);

    // Dispose cleanly
    await page.evaluate(async (appName) => {
      const { controller } = (window as unknown as SandboxStylesheetsWindow).__SANDBOX_APPS__![appName];
      await controller.dispose();
    }, name);
  });

  test('dispose() does not deadlock when a replayed stylesheet <link> hangs indefinitely', async ({ page }) => {
    let releaseHungLink: (() => void) | undefined;
    let linkRequested = 0;
    await page.route('**/hung-replay.css', async (route) => {
      linkRequested += 1;
      if (linkRequested === 1) {
        await route.fulfill({ status: 200, contentType: 'text/css', body: '.probe { color: rgb(1, 2, 3); }' });
        return;
      }
      // Second request (on remount replay) hangs until test teardown
      await new Promise<void>((resolve) => {
        releaseHungLink = resolve;
      });
      await route.abort();
    });

    try {
      const name = 'hung-replay-link';
      await mountApp(page, name);
      await page.evaluate((appName) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = `${location.origin}/hung-replay.css`;
        document.querySelector(`[data-app="${appName}"] qiankun-head`)!.appendChild(link);
      }, name);
      await expect(page.locator(`[data-app="${name}"] .probe`)).toHaveCSS('color', 'rgb(1, 2, 3)');

      // Unmount, clear container, start remount (which hangs on the replayed <link>), then immediately dispose.
      const outcome = await page.evaluate(
        async ({ appName, html }) => {
          const { container, controller } = (window as unknown as SandboxStylesheetsWindow).__SANDBOX_APPS__![appName];
          await controller.unmount();
          container.innerHTML = html;
          const remountPromise = controller.mount(container).catch((err: unknown) => String(err));
          // Let mount enter attachRecordedStylesheets and insert the cloned <link>
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          const disposeResult = await Promise.race([
            controller.dispose().then(() => 'disposed'),
            new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 2000)),
          ]);
          const remountResult = await Promise.race([
            remountPromise,
            new Promise<string>((resolve) => setTimeout(() => resolve('remount-hung'), 500)),
          ]);
          return { disposeResult, remountResult };
        },
        { appName: name, html: CONTAINER_HTML },
      );

      expect(outcome.disposeResult).toBe('disposed');
      expect(outcome.remountResult).not.toBe('remount-hung');
    } finally {
      releaseHungLink?.();
    }
  });

  test('releases detached containers across repeated fresh-container remounts while sandbox stays alive', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium CDP HeapProfiler.collectGarbage for deterministic WeakRef GC');

    const cdp: CDPSession = await page.context().newCDPSession(page);
    await page.evaluate(async () => {
      const win = window as unknown as SandboxStylesheetsWindow & {
        __DETACHED_CONTAINER_REFS__?: Array<WeakRef<HTMLElement>>;
        __LIVE_SANDBOX__?: SandboxController;
      };
      const refs: Array<WeakRef<HTMLElement>> = [];
      let currentContainer = document.createElement('div');
      document.body.appendChild(currentContainer);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox('fresh-container-gc', {
        container: () => currentContainer,
        nodeTransformer: (node) => node,
        fetch: window.fetch.bind(window),
      });
      win.__LIVE_SANDBOX__ = controller;

      for (let i = 0; i < 10; i += 1) {
        const nextContainer = document.createElement('div');
        nextContainer.dataset.cycle = String(i);
        document.body.appendChild(nextContainer);
        currentContainer = nextContainer;
        await controller.mount(nextContainer);
        await controller.unmount();
        nextContainer.remove();
        refs.push(new WeakRef(nextContainer));
      }
      // Point getter to a fresh live container so currentContainer does not pin the last detached div
      currentContainer = document.createElement('div');
      document.body.appendChild(currentContainer);
      win.__DETACHED_CONTAINER_REFS__ = refs;
    });

    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await cdp.send('HeapProfiler.collectGarbage');
    await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    await cdp.send('HeapProfiler.collectGarbage');

    const aliveCount = await page.evaluate(() => {
      const refs = (window as unknown as { __DETACHED_CONTAINER_REFS__?: Array<WeakRef<HTMLElement>> })
        .__DETACHED_CONTAINER_REFS__!;
      return refs.filter((ref) => ref.deref() !== undefined).length;
    });
    expect(aliveCount).toBe(0);

    await page.evaluate(async () => {
      const win = window as unknown as { __LIVE_SANDBOX__?: SandboxController };
      await win.__LIVE_SANDBOX__?.dispose();
    });
  });
});
