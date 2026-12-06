import { expect, type Page, test } from '@playwright/test';

const ANCHOR_COLOR = 'rgb(10, 20, 30)';
const INSERTED_COLOR = 'rgb(40, 50, 60)';
const FALLBACK_BACKGROUND = 'rgb(1, 2, 3)';
const CONTAINER_HTML = '<qiankun-head></qiankun-head><p class="probe">probe</p>';

type SandboxController = { mount(container: HTMLElement): Promise<void>; unmount(): Promise<void> };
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
});
