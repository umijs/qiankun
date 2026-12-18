import { expect, type Page, test } from '@playwright/test';
import { loadApp, remountApp, unmountApp } from './helpers';

const ANCHOR_COLOR = 'rgb(10, 20, 30)';
const INSERTED_COLOR = 'rgb(40, 50, 60)';
const FALLBACK_BACKGROUND = 'rgb(1, 2, 3)';
const CONTAINER_HTML = '<qiankun-head></qiankun-head><p class="probe">probe</p>';

type SandboxController = {
  mount(container: HTMLElement): Promise<void>;
  unmount(): Promise<void>;
  dispose(): Promise<void>;
};
type SandboxStylesheetsWindow = Window & {
  __SANDBOX_UNDER_TEST__: {
    createSandbox(
      appName: string,
      options: {
        container: HTMLElement;
        nodeTransformer: <T extends Node>(node: T) => T;
        fetch: typeof fetch;
        styleIsolation?: boolean;
      },
    ): SandboxController;
  };
  __SANDBOX_APPS__?: Record<string, { container: HTMLElement; controller: SandboxController }>;
  __CACHED_SHEETS__?: Record<string, { style: HTMLStyleElement; sheet: CSSStyleSheet }>;
};

/** Mount a sandbox into a fresh container, which the later steps find by the app name. */
async function mountApp(page: Page, name: string, opts?: { styleIsolation?: boolean }) {
  await page.evaluate(
    async ({ name, html, styleIsolation }) => {
      const win = window as unknown as SandboxStylesheetsWindow;
      const container = document.createElement('div');
      container.dataset.app = name;
      container.innerHTML = html;
      document.body.appendChild(container);
      const controller = win.__SANDBOX_UNDER_TEST__.createSandbox(name, {
        container,
        nodeTransformer: (node) => node,
        fetch: window.fetch.bind(window),
        styleIsolation,
      });
      await controller.mount(container);
      (win.__SANDBOX_APPS__ ??= {})[name] = { container, controller };
    },
    { name, html: CONTAINER_HTML, styleIsolation: opts?.styleIsolation },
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

  test('raw CSSOM invariants: host prototype stays native, in-place rule edits survive early detach, and dispose stops forwarding', async ({
    page,
  }) => {
    const name = 'cssom-invariants';
    const MUTATED_COLOR = 'rgb(70, 80, 90)';
    const probe = page.locator(`[data-app="${name}"] .probe`);
    await mountApp(page, name);

    // Default configuration must not disturb host CSSOM behavior (e.g. missing-arg deleteRule throws TypeError)
    const hostDeleteError = await page.evaluate(() => {
      const hostSheet = new CSSStyleSheet();
      hostSheet.insertRule('.host { color: red; }');
      try {
        (hostSheet.deleteRule as unknown as () => void)();
        return { threw: null, remaining: hostSheet.cssRules.length };
      } catch (error) {
        return { threw: (error as Error).name, remaining: hostSheet.cssRules.length };
      }
    });
    expect(hostDeleteError).toEqual({ threw: 'TypeError', remaining: 1 });

    // In-place CSSStyleDeclaration edits survive host clearing container synchronously before unmount
    const sheetWasNullAtUnmount = await page.evaluate(
      async ({ name, anchorColor, mutatedColor, html }) => {
        const win = window as unknown as SandboxStylesheetsWindow;
        const { container, controller } = win.__SANDBOX_APPS__![name];
        const head = container.querySelector('qiankun-head')!;
        const style = document.createElement('style');
        head.appendChild(style);
        const sheet = style.sheet!;
        sheet.insertRule(`.probe { color: ${anchorColor}; }`, 0);
        (sheet.cssRules[0] as CSSStyleRule).style.color = mutatedColor;
        win.__CACHED_SHEETS__ = { primary: { style, sheet } };

        container.innerHTML = '';
        const wasNull = style.sheet === null;

        await controller.unmount();
        container.innerHTML = html;
        await controller.mount(container);
        return wasNull;
      },
      { name, anchorColor: ANCHOR_COLOR, mutatedColor: MUTATED_COLOR, html: CONTAINER_HTML },
    );
    expect(sheetWasNullAtUnmount).toBe(true);
    await expect(probe).toHaveCSS('color', MUTATED_COLOR);

    // After terminal dispose(), the retired sheet must stop forwarding even when the style remains in DOM with another sandbox active
    await mountApp(page, 'cssom-peer');
    const leakedAfterDispose = await page.evaluate(async (name) => {
      const win = window as unknown as SandboxStylesheetsWindow;
      const { controller } = win.__SANDBOX_APPS__![name];
      const { primary } = win.__CACHED_SHEETS__!;
      await controller.dispose();
      const liveSheetBefore = primary.style.sheet!;
      const countBefore = liveSheetBefore.cssRules.length;
      primary.sheet.insertRule('.probe { opacity: 0.5; }', primary.sheet.cssRules.length);
      return liveSheetBefore.cssRules.length - countBefore;
    }, name);
    expect(leakedAfterDispose).toBe(0);
  });
});

test.describe('real CSS-in-JS (styled-components + @emotion/css) across micro-app remounts', () => {
  const SC_INITIAL_COLOR = 'rgb(10, 20, 30)';
  const SC_INITIAL_BG = 'rgb(220, 230, 240)';
  const SC_REMOUNT_BG = 'rgb(40, 50, 60)';
  const SC_LAZY_BORDER = 'rgb(70, 80, 90)';
  const SC_GLOBAL_INITIAL = 'rgb(180, 60, 40)';
  const SC_GLOBAL_UPDATED = 'rgb(20, 140, 80)';
  const EMOTION_INITIAL_COLOR = 'rgb(25, 95, 165)';
  const EMOTION_DYNAMIC_BG = 'rgb(110, 45, 155)';

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  for (const styleIsolation of [false, true]) {
    test(`styled-components and @emotion/css preserve and mutate CSSOM sheets across warm remounts (styleIsolation=${String(styleIsolation)})`, async ({
      page,
    }) => {
      const key = styleIsolation ? 'cssinjs-isolated' : 'cssinjs-plain';

      await page.evaluate(() => {
        const outside = document.createElement('p');
        outside.className = 'cssinjs-global-probe';
        outside.dataset.testid = 'outside-global-probe';
        outside.textContent = 'host global probe';
        document.body.appendChild(outside);
      });
      const outsideProbe = page.getByTestId('outside-global-probe');

      await loadApp(page, 'sub-cssinjs', { sandbox: { styleIsolation } }, key);

      const scCard = page.getByTestId('sc-card');
      const scGlobalProbe = page.getByTestId('sc-global-probe');
      const emotionCard = page.getByTestId('emotion-card');
      await expect(page.getByTestId('cssinjs-mount-count')).toHaveText('mount:1');

      // Verify both libraries are genuinely running in CSSOM mode inside <qiankun-head> (empty textContent + non-empty cssRules)
      const initialCssom = await page.evaluate((instanceKey) => {
        const head = document.querySelector(`#container-${instanceKey} qiankun-head`)!;
        const scStyle = head.querySelector<HTMLStyleElement>('style[data-styled]')!;
        const emotionStyle = head.querySelector<HTMLStyleElement>('style[data-emotion]')!;
        return {
          scText: scStyle.textContent,
          scRules: Array.from(scStyle.sheet!.cssRules, (rule) => rule.cssText),
          emotionText: emotionStyle.textContent,
          emotionRules: Array.from(emotionStyle.sheet!.cssRules, (rule) => rule.cssText),
        };
      }, key);
      expect(initialCssom.scText).toBe('');
      expect(initialCssom.scRules.length).toBeGreaterThan(0);
      expect(initialCssom.emotionText).toBe('');
      expect(initialCssom.emotionRules.length).toBeGreaterThan(0);

      // Verify Mount #1 styles (including keyframes animation opacity at t=0 paused)
      await expect(scCard).toHaveCSS('color', SC_INITIAL_COLOR);
      await expect(scCard).toHaveCSS('background-color', SC_INITIAL_BG);
      await expect(scCard).toHaveCSS('opacity', '0.4');
      await expect(scGlobalProbe).toHaveCSS('border-bottom-color', SC_GLOBAL_INITIAL);
      await expect(emotionCard).toHaveCSS('color', EMOTION_INITIAL_COLOR);
      await expect(emotionCard).toHaveCSS('opacity', '0.5');
      if (styleIsolation) {
        await expect(outsideProbe).not.toHaveCSS('border-bottom-color', SC_GLOBAL_INITIAL);
      }

      // Warm Remount #1: container is cleared & recreated; neither library re-inserts cached rules
      await unmountApp(page, key);
      await remountApp(page, key);
      await expect(page.getByTestId('cssinjs-mount-count')).toHaveText('mount:2');

      // Mount #1 rules must be replayed intact without double-wrapping @scope or double-prefixing @keyframes
      const replayedCssom = await page.evaluate((instanceKey) => {
        const head = document.querySelector(`#container-${instanceKey} qiankun-head`)!;
        const scStyle = head.querySelector<HTMLStyleElement>('style[data-styled]')!;
        const emotionStyle = head.querySelector<HTMLStyleElement>('style[data-emotion]')!;
        return {
          scRules: Array.from(scStyle.sheet!.cssRules, (rule) => rule.cssText),
          emotionRules: Array.from(emotionStyle.sheet!.cssRules, (rule) => rule.cssText),
        };
      }, key);
      expect(replayedCssom.scRules).toEqual(initialCssom.scRules);
      expect(replayedCssom.emotionRules).toEqual(initialCssom.emotionRules);

      await expect(scCard).toHaveCSS('color', SC_INITIAL_COLOR);
      await expect(scCard).toHaveCSS('background-color', SC_INITIAL_BG);
      await expect(scCard).toHaveCSS('opacity', '0.4');
      await expect(scGlobalProbe).toHaveCSS('border-bottom-color', SC_GLOBAL_INITIAL);
      await expect(emotionCard).toHaveCSS('color', EMOTION_INITIAL_COLOR);
      await expect(emotionCard).toHaveCSS('opacity', '0.5');

      // Trigger brand-new CSSOM rules AFTER remount through styled-components' cached CSSOMTag sheet and @emotion/css
      await page.getByTestId('enable-dynamic').click();
      await expect(scCard).toHaveCSS('background-color', SC_REMOUNT_BG);
      await expect(page.getByTestId('sc-lazy-badge')).toHaveCSS('border-top-color', SC_LAZY_BORDER);
      await expect(emotionCard).toHaveCSS('background-color', EMOTION_DYNAMIC_BG);

      // Update createGlobalStyle color (exercises styled-components deleteRule + insertRule on the cached sheet)
      await page.getByTestId('update-global-color').click();
      await expect(scGlobalProbe).toHaveCSS('border-bottom-color', SC_GLOBAL_UPDATED);
      if (styleIsolation) {
        await expect(outsideProbe).not.toHaveCSS('border-bottom-color', SC_GLOBAL_UPDATED);
      }

      // Warm Remount #2: both Mount #1 and post-remount dynamic rules must survive
      await unmountApp(page, key);
      await remountApp(page, key);
      await expect(page.getByTestId('cssinjs-mount-count')).toHaveText('mount:3');
      await expect(scCard).toHaveCSS('color', SC_INITIAL_COLOR);
      await expect(emotionCard).toHaveCSS('color', EMOTION_INITIAL_COLOR);

      // Re-enable dynamic classes (already cached in styled-components/emotion JS maps, so they rely on replayed rules!)
      await page.getByTestId('enable-dynamic').click();
      await expect(scCard).toHaveCSS('background-color', SC_REMOUNT_BG);
      await expect(page.getByTestId('sc-lazy-badge')).toHaveCSS('border-top-color', SC_LAZY_BORDER);
      await expect(emotionCard).toHaveCSS('background-color', EMOTION_DYNAMIC_BG);

      // Unmount createGlobalStyle (deleteRule via cached sheet), then verify removal persists across remount
      await page.getByTestId('toggle-global').click();
      await expect(scGlobalProbe).not.toHaveCSS('border-bottom-color', SC_GLOBAL_INITIAL);
      await expect(scGlobalProbe).not.toHaveCSS('border-bottom-color', SC_GLOBAL_UPDATED);
    });
  }

  test('styled-components and @emotion/css survive early container clearing before unmount and whole-container detach/reattach', async ({
    page,
  }) => {
    const key = 'cssinjs-early-detach';
    await loadApp(page, 'sub-cssinjs', { sandbox: { styleIsolation: true } }, key);

    const scCard = page.getByTestId('sc-card');
    const emotionCard = page.getByTestId('emotion-card');
    await expect(scCard).toHaveCSS('color', SC_INITIAL_COLOR);
    await expect(emotionCard).toHaveCSS('color', EMOTION_INITIAL_COLOR);

    // 1. Host clears container DOM synchronously BEFORE unmount() runs (both style.sheet pointers become null immediately)
    const sheetsWereNull = await page.evaluate((instanceKey) => {
      const container = document.getElementById(`container-${instanceKey}`)!;
      const scStyle = container.querySelector<HTMLStyleElement>('style[data-styled]')!;
      const emotionStyle = container.querySelector<HTMLStyleElement>('style[data-emotion]')!;
      container.innerHTML = '';
      return scStyle.sheet === null && emotionStyle.sheet === null;
    }, key);
    expect(sheetsWereNull).toBe(true);

    await unmountApp(page, key);
    await remountApp(page, key);
    await expect(page.getByTestId('cssinjs-mount-count')).toHaveText('mount:2');
    await expect(scCard).toHaveCSS('color', SC_INITIAL_COLOR);
    await expect(scCard).toHaveCSS('background-color', SC_INITIAL_BG);
    await expect(emotionCard).toHaveCSS('color', EMOTION_INITIAL_COLOR);

    // Dynamic styles inserted after early-detach remount must also work
    await page.getByTestId('enable-dynamic').click();
    await expect(scCard).toHaveCSS('background-color', SC_REMOUNT_BG);
    await expect(page.getByTestId('sc-lazy-badge')).toHaveCSS('border-top-color', SC_LAZY_BORDER);
    await expect(emotionCard).toHaveCSS('background-color', EMOTION_DYNAMIC_BG);

    // 2. Host detaches and reattaches the WHOLE container between unmount and remount without clearing innerHTML
    await unmountApp(page, key);
    await page.evaluate((instanceKey) => {
      const container = document.getElementById(`container-${instanceKey}`)!;
      container.remove();
      document.getElementById('containers')!.appendChild(container);
    }, key);
    await remountApp(page, key);
    await expect(page.getByTestId('cssinjs-mount-count')).toHaveText('mount:3');
    await expect(scCard).toHaveCSS('color', SC_INITIAL_COLOR);
    await expect(emotionCard).toHaveCSS('color', EMOTION_INITIAL_COLOR);
  });
});
