import { expect, test } from '@playwright/test';
import { SUB_APP_ENTRIES } from '../ports';
import { type E2EWindow, loadApp, remountApp, unmountApp } from './helpers';

const BLUE = 'rgb(0, 0, 255)';
const RED = 'rgb(255, 0, 0)';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test.describe('runtime style isolation (@scope)', () => {
  test('inline resources keep the entry base across streaming, insertion and mounted updates', async ({ page }) => {
    const entry = SUB_APP_ENTRIES['sub-style-base'];
    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/style-assets/')) requests.push(request.url());
    });
    await loadApp(page, 'sub-style-base', { sandbox: { styleIsolation: true } });
    const target = page.getByTestId('resource-probe');
    for (const phase of ['initial', 'inserted', 'empty', 'innerHTML', 'textContent'] as const) {
      if (phase !== 'initial') {
        await page.evaluate((phase) => {
          const head = document.querySelector('[data-name="sub-style-base"] qiankun-head')!;
          let style = head.querySelector<HTMLStyleElement>('[data-testid="resource-style"]')!;
          const css = `@import './nested/theme.css?phase=${phase}'; .resource-probe { background-image: url('./icon.svg?phase=${phase}') }`;
          if (phase === 'inserted' || phase === 'empty') {
            style.remove();
            style = document.createElement('style');
            style.dataset.testid = 'resource-style';
            if (phase === 'inserted') style.textContent = css;
            head.appendChild(style);
            if (phase === 'empty') style.textContent = css;
          } else {
            style[phase] = css;
          }
        }, phase);
      }
      const icon = new URL(`./icon.svg?phase=${phase}`, entry).href;
      const imported = new URL('./nested/imported.svg', entry).href;
      await expect(target).toHaveCSS('background-image', `url("${icon}")`);
      await expect(target).toHaveCSS('mask-image', `url("${imported}")`);
      await expect(target).toHaveCSS('color', 'rgb(31, 47, 63)');
      expect(requests).toContain(new URL(`./nested/theme.css?phase=${phase}`, entry).href);
      await expect.poll(() => requests.includes(icon)).toBe(true);
    }
    expect(requests.every((url) => new URL(url).origin === new URL(entry).origin)).toBe(true);
    await page.evaluate(() => (window as unknown as E2EWindow).__E2E__.unload('sub-style-base'));
  });

  for (const explicit of [false, true]) {
    test(`standalone inline resources use ${explicit ? 'explicit assetBaseURI' : 'the current document base'}`, async ({
      page,
    }) => {
      const requests: string[] = [];
      await page.route('**/standalone-base/**', async (route) => {
        requests.push(route.request().url());
        const css = '.standalone-probe { color: rgb(31, 47, 63); mask-image: url("./imported.svg") }';
        await route.fulfill({
          contentType: route.request().url().includes('.css') ? 'text/css' : 'image/svg+xml',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: route.request().url().includes('.css')
            ? css
            : '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        });
      });
      const hostBase = new URL('/standalone-base/first/index.html', page.url()).href;
      const changedBase = new URL('/standalone-base/changed/index.html', page.url()).href;
      const assetBaseURI = explicit
        ? new URL('/standalone-base/micro/index.html', SUB_APP_ENTRIES['sub-classic']).href
        : undefined;
      await page.evaluate(
        async ({ hostBase, assetBaseURI }) => {
          const base = document.createElement('base');
          base.href = hostBase;
          document.head.appendChild(base);
          await (window as unknown as E2EWindow).__E2E__.createStyleSandbox(assetBaseURI);
          const target = document.createElement('p');
          target.className = 'standalone-probe';
          target.textContent = 'Standalone resources';
          document.querySelector('[data-name="style-sandbox"]')!.appendChild(target);
        },
        { hostBase, assetBaseURI },
      );
      try {
        for (const phase of ['inserted', 'empty', 'innerHTML', 'textContent'] as const) {
          const baseURI = assetBaseURI ?? (phase === 'inserted' ? hostBase : changedBase);
          await page.evaluate(
            ({ phase, changedBase }) => {
              if (phase !== 'inserted') document.querySelector('base')!.href = changedBase;
              const head = document.querySelector('[data-name="style-sandbox"] qiankun-head')!;
              let style = head.querySelector('style');
              const css = `@import './nested/theme.css?phase=${phase}'; .standalone-probe { background-image: url('./icon.svg?phase=${phase}') }`;
              if (phase === 'inserted' || phase === 'empty') {
                style?.remove();
                style = document.createElement('style');
                if (phase === 'inserted') style.textContent = css;
                head.appendChild(style);
                if (phase === 'empty') style.textContent = css;
              } else {
                style![phase] = css;
              }
            },
            { phase, changedBase },
          );
          const target = page.locator('.standalone-probe');
          await expect(target).toHaveCSS(
            'background-image',
            `url("${new URL(`./icon.svg?phase=${phase}`, baseURI).href}")`,
          );
          await expect(target).toHaveCSS('mask-image', `url("${new URL('./nested/imported.svg', baseURI).href}")`);
          await expect(target).toHaveCSS('color', 'rgb(31, 47, 63)');
          expect(requests).toContain(new URL(`./nested/theme.css?phase=${phase}`, baseURI).href);
        }
      } finally {
        await page.evaluate(async () => {
          await (window as unknown as E2EWindow).__E2E__.disposeStyleSandbox();
          document.querySelector('base')!.remove();
        });
      }
    });
  }

  test('keyword, quoted and escaped names retain native animation semantics', async ({ page }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
    const names = await page.evaluate(() => {
      const container = document.querySelector('[data-name="sub-classic"]')!;
      const style = document.createElement('style');
      style.textContent = String.raw`
        @keyframes linear { to { opacity: .4 } }
        @-webkit-keyframes "fade\22 in" { to { opacity: .5 } }
        @keyframes fade-in { to { opacity: .6 } }
        @keyframes auto { to { opacity: .7 } }
        @keyframes infinite { to { opacity: .8 } }
        h1 { animation: linear 10s linear paused both, "fade\22 in" 10s paused both, fade\2d in 10s paused both, calc(5s * 2) auto paused both, calc(2) 10s infinite paused both }
      `;
      container.querySelector('qiankun-head')!.appendChild(style);
      return container
        .querySelector('h1')!
        .getAnimations()
        .map((animation) => (animation as CSSAnimation).animationName)
        .sort();
    });
    expect(names).toEqual([
      '__qk_sub-classic_auto',
      '__qk_sub-classic_fade"in',
      '__qk_sub-classic_fade-in',
      '__qk_sub-classic_infinite',
      '__qk_sub-classic_linear',
    ]);
  });

  test('6-digit hex escapes, Tailwind escaped selectors, pseudo-classes, and CSSOM warm remount stay isolated', async ({
    page,
  }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
    const check = () =>
      page.evaluate(() => {
        const container = document.querySelector('[data-name="sub-classic"]')!;
        const head = container.querySelector('qiankun-head')!;
        if (!head.querySelector('[data-testid="escape-style"]')) {
          const style = document.createElement('style');
          style.dataset.testid = 'escape-style';
          style.textContent = String.raw`
            @\00006beyframes hexSpin { to { opacity: .6 } }
            .content-\[\'a\'\] { color: rgb(11, 22, 33); }
            .a\{b { content: "\e600"; }
            animation:hover { color: rgb(44, 55, 66); }
            h1 { ani\00006dation: hexSpin 10s paused both; }
          `;
          head.appendChild(style);
        }
        if (!head.querySelector('[data-testid="cssom-remount-style"]')) {
          const cssomStyle = document.createElement('style');
          cssomStyle.dataset.testid = 'cssom-remount-style';
          head.appendChild(cssomStyle);
          cssomStyle.sheet!.insertRule('h1 { letter-spacing: 2px; }', 0);
        }
        const h1 = container.querySelector('h1')!;
        const cssomStyle = head.querySelector<HTMLStyleElement>('[data-testid="cssom-remount-style"]')!;
        const cssomTexts = Array.from(cssomStyle.sheet!.cssRules).map((rule) => rule.cssText);
        const escapedEl =
          container.querySelector('[data-testid="tw-probe"]') ??
          (() => {
            const el = document.createElement('span');
            el.dataset.testid = 'tw-probe';
            el.className = "content-['a']";
            container.appendChild(el);
            return el;
          })();
        return {
          animationNames: h1.getAnimations().map((a) => (a as CSSAnimation).animationName),
          twColor: getComputedStyle(escapedEl).color,
          letterSpacing: getComputedStyle(h1).letterSpacing,
          cssomScopeCount: cssomTexts.join('\n').match(/@scope/g)?.length ?? 0,
        };
      });

    expect(await check()).toEqual({
      animationNames: ['__qk_sub-classic_hexSpin'],
      twColor: 'rgb(11, 22, 33)',
      letterSpacing: '2px',
      cssomScopeCount: 1,
    });

    await unmountApp(page, 'sub-classic');
    await page.evaluate(() => (window as unknown as E2EWindow).__E2E__.remount('sub-classic'));

    expect(await check()).toEqual({
      animationNames: ['__qk_sub-classic_hexSpin'],
      twColor: 'rgb(11, 22, 33)',
      letterSpacing: '2px',
      cssomScopeCount: 1,
    });
  });

  test('two isolated apps keep same-name animations independent after text updates', async ({ page }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
    await loadApp(page, 'sub-classic-bodyless', { sandbox: { styleIsolation: true } });
    const result = await page.evaluate(() => {
      const cases = [
        { name: 'sub-classic', selector: 'h1', opacity: '.3' },
        { name: 'sub-classic-bodyless', selector: '[data-testid="bodyless-static-target"]', opacity: '.9' },
      ];
      return cases
        .map(({ name, selector, opacity }) => {
          const container = document.querySelector(`[data-name="${name}"]`)!;
          const style = document.createElement('style');
          container.querySelector('qiankun-head')!.appendChild(style);
          style.textContent = `${selector} { animation: shared 10s paused both }`;
          const effect = document.createElement('style');
          effect.innerHTML = `@keyframes shared { from { opacity: ${opacity} } to { opacity: ${opacity} } }`;
          container.querySelector('qiankun-head')!.appendChild(effect);
          return { container, selector };
        })
        .map(({ container, selector }) => {
          const target = container.querySelector(selector)!;
          return {
            name: getComputedStyle(target).animationName,
            opacity: getComputedStyle(target).opacity,
            count: target.getAnimations().length,
          };
        });
    });
    expect(result).toEqual([
      { name: '__qk_sub-classic_shared', opacity: '0.3', count: 1 },
      { name: '__qk_sub-classic-bodyless_shared', opacity: '0.9', count: 1 },
    ]);
  });

  for (const carrier of ['style-style', 'style-link', 'link-style', 'link-link', 'cssom'] as const) {
    for (const definitionFirst of [false, true]) {
      test(`cross-sheet animations: ${carrier}, ${definitionFirst ? 'definition' : 'reference'} first`, async ({
        page,
      }) => {
        await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
        const result = await page.evaluate(
          async ({ carrier, definitionFirst }) => {
            const container = document.querySelector('[data-name="sub-classic"]')!;
            const head = container.querySelector('qiankun-head')!;
            const hostStyle = document.createElement('style');
            hostStyle.textContent =
              '@keyframes shared { from { opacity: .2 } to { opacity: .2 } } #host-animation { animation: shared 10s paused both }';
            document.head.appendChild(hostStyle);
            const host = document.createElement('div');
            host.id = 'host-animation';
            document.body.appendChild(host);
            const definition = '@keyframes shared { from { opacity: .8 } to { opacity: .8 } }';
            const reference = '[data-testid="classic-title"] { animation: shared 10s paused both }';
            const sheet = document.createElement('style');
            if (carrier === 'cssom') head.appendChild(sheet);
            const insert = async (css: string, kind: string) => {
              if (carrier === 'cssom') {
                sheet.sheet!.insertRule(css, sheet.sheet!.cssRules.length);
              } else if (kind === 'link') {
                const link = document.createElement('link');
                link.rel = 'stylesheet';
                const url = URL.createObjectURL(new Blob([css], { type: 'text/css' }));
                link.href = url;
                await new Promise<void>((resolve, reject) => {
                  link.onload = () => resolve();
                  link.onerror = () => reject(new Error('stylesheet failed'));
                  head.appendChild(link);
                });
                URL.revokeObjectURL(url);
              } else {
                const style = document.createElement('style');
                style.textContent = css;
                head.appendChild(style);
              }
            };
            const [definitionKind, referenceKind] = carrier.split('-');
            if (definitionFirst) {
              await insert(definition, definitionKind);
              await insert(reference, referenceKind);
            } else {
              await insert(reference, referenceKind);
              await insert(definition, definitionKind);
            }
            const child = container.querySelector('[data-testid="classic-title"]')!;
            return {
              hostAnimations: host.getAnimations().length,
              childAnimations: child.getAnimations().length,
              hostOpacity: getComputedStyle(host).opacity,
              childOpacity: getComputedStyle(child).opacity,
              hostName: getComputedStyle(host).animationName,
              childName: getComputedStyle(child).animationName,
            };
          },
          { carrier, definitionFirst },
        );
        expect(result).toEqual({
          hostAnimations: 1,
          childAnimations: 1,
          hostOpacity: '0.2',
          childOpacity: '0.8',
          hostName: 'shared',
          childName: '__qk_sub-classic_shared',
        });
      });
    }
  }

  for (const property of ['innerHTML', 'textContent'] as const) {
    test(`mounted style.${property} is isolated synchronously and replaces CSSOM edits`, async ({ page }) => {
      await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
      const result = await page.evaluate((property) => {
        const container = document.querySelector('[data-name="sub-classic"]')!;
        const style = document.createElement('style');
        container.querySelector('qiankun-head')!.appendChild(style);
        const css = 'h1 { color: rgb(10, 20, 30) }';
        style[property] = css;
        const first = getComputedStyle(document.querySelector('#main-title')!).color;
        style.sheet!.insertRule('h1 { color: rgb(60, 70, 80) }', style.sheet!.cssRules.length);
        const cssomColor = getComputedStyle(container.querySelector('h1')!).color;
        // rc-util compares against the source CSS, then assigns the same source again.
        if (style.innerHTML !== css) style[property] = css;
        return {
          first,
          after: getComputedStyle(document.querySelector('#main-title')!).color,
          child: getComputedStyle(container.querySelector('h1')!).color,
          cssomColor,
          scopes: style.textContent!.match(/@scope/g)!.length,
        };
      }, property);
      expect(result).toEqual({
        first: BLUE,
        after: BLUE,
        child: 'rgb(10, 20, 30)',
        cssomColor: 'rgb(60, 70, 80)',
        scopes: 1,
      });
    });

    test(`loader-created live styles also isolate subsequent ${property} writes`, async ({ page }) => {
      await loadApp(page, 'sub-classic-bodyless', { sandbox: { styleIsolation: true } });
      const result = await page.evaluate((property) => {
        const style = document.querySelector<HTMLStyleElement>('[data-testid="bodyless-static-style"]')!;
        style[property] =
          'h1 { color: rgb(23, 45, 67) } [data-testid="bodyless-static-target"] { color: rgb(23, 45, 67) }';
        return {
          host: getComputedStyle(document.querySelector('#main-title')!).color,
          child: getComputedStyle(document.querySelector('[data-testid="bodyless-static-target"]')!).color,
        };
      }, property);
      expect(result).toEqual({ host: BLUE, child: 'rgb(23, 45, 67)' });
    });
  }

  test('cssinjs reference/effect sheets survive same-hash reinjection and warm remount', async ({ page }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
    const update = () =>
      page.evaluate(() => {
        const head = document.querySelector('[data-name="sub-classic"] qiankun-head')!;
        const updateCSS = (css: string, hash: string) => {
          const existing = head.querySelector<HTMLStyleElement>(`style[data-css-hash="${hash}"]`);
          if (existing) {
            if (existing.innerHTML !== css) existing.innerHTML = css;
            return;
          }
          const style = document.createElement('style');
          style.dataset.cssHash = hash;
          style.innerHTML = css;
          head.appendChild(style);
        };
        updateCSS(
          'h1 { --theme-color: rgb(42, 43, 44); color: var(--theme-color); animation: zoom 10s paused both }',
          'component',
        );
        updateCSS('@keyframes zoom { from { opacity: .7 } to { opacity: .7 } }', '_effect-zoom');
        const child = document.querySelector('[data-name="sub-classic"] h1')!;
        return {
          host: getComputedStyle(document.querySelector('#main-title')!).color,
          child: getComputedStyle(child).color,
          animations: child.getAnimations().length,
          opacity: getComputedStyle(child).opacity,
          sheets: head.querySelectorAll('style[data-css-hash]').length,
        };
      });
    const expected = { host: BLUE, child: 'rgb(42, 43, 44)', animations: 1, opacity: '0.7', sheets: 2 };
    expect(await update()).toEqual(expected);
    expect(await update()).toEqual(expected);
    await unmountApp(page, 'sub-classic');
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);
    await page.evaluate(() => (window as unknown as E2EWindow).__E2E__.remount('sub-classic'));
    expect(await update()).toEqual(expected);
  });

  test('without styleIsolation the sub app global css leaks into the main app (control)', async ({ page }) => {
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);

    await loadApp(page, 'sub-classic');
    await expect(page.getByTestId('classic-title')).toBeVisible();

    // sub-classic ships `h1 { color: red }`: unscoped it wins over the main rule by document order
    await expect(page.locator('#main-title')).toHaveCSS('color', RED);
  });

  test('with styleIsolation the sub app css stays inside its container', async ({ page }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
    await expect(page.getByTestId('classic-title')).toBeVisible();

    // sub app styles still apply to its own DOM...
    await expect(page.getByTestId('classic-title')).toHaveCSS('color', RED);
    // ...but no longer affect the main app
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);
  });

  test('a body-less entry keeps static and dynamically appended styles in the app container', async ({ page }) => {
    const STATIC = 'rgb(11, 12, 13)';
    const DYNAMIC_HEAD = 'rgb(21, 22, 23)';
    const DYNAMIC_BODY = 'rgb(31, 32, 33)';

    await loadApp(page, 'sub-classic-bodyless', { sandbox: { styleIsolation: true } });

    const container = page.locator('[data-name="sub-classic-bodyless"]');
    const virtualHead = container.locator(':scope > qiankun-head');

    // WritableDOM accepts a source entry without an explicit <body>; the sandbox exposes the app
    // container itself as document.body rather than inserting a body element into the live DOM.
    await expect(container.locator('body')).toHaveCount(0);
    await expect(virtualHead).toHaveCount(1);

    const staticStyle = virtualHead.locator(':scope > style[data-testid="bodyless-static-style"]');
    const dynamicHeadStyle = virtualHead.locator(':scope > style[data-testid="bodyless-dynamic-head-style"]');
    const dynamicBodyStyle = container.locator(':scope > style[data-testid="bodyless-dynamic-body-style"]');

    // Static head content and document.head insertions stay in the virtual head; document.body
    // insertions land directly in the app container. All three still pass through @scope isolation.
    await expect(staticStyle).toHaveCount(1);
    await expect(dynamicHeadStyle).toHaveCount(1);
    await expect(dynamicBodyStyle).toHaveCount(1);
    const scopedStyles = await Promise.all(
      [staticStyle, dynamicHeadStyle, dynamicBodyStyle].map((style) =>
        style.evaluate((element) => (element.textContent ?? '').trim().startsWith('@scope')),
      ),
    );
    expect(scopedStyles).toEqual([true, true, true]);

    await expect(page.getByTestId('bodyless-static-target')).toHaveCSS('color', STATIC);
    await expect(page.getByTestId('bodyless-dynamic-head-target')).toHaveCSS('color', DYNAMIC_HEAD);
    await expect(page.getByTestId('bodyless-dynamic-body-target')).toHaveCSS('color', DYNAMIC_BODY);
  });

  test('a fragment-wrapped innerHTML style (jQuery-style injection) is scoped too', async ({ page }) => {
    const INJECTED = 'rgb(1, 2, 3)';

    await loadApp(page, 'sub-classic-multiscript', { sandbox: { styleIsolation: true } });
    await expect(page.getByTestId('script-order')).toBeVisible();

    // the injected style was routed into the app container and @scope-wrapped...
    const styleInfo = await page.evaluate(() => {
      const style = document.querySelector('style[data-testid="fragment-style"]');
      return style
        ? {
            inContainer: !!style.closest('[data-name="sub-classic-multiscript"]'),
            scoped: (style.textContent ?? '').trim().startsWith('@scope'),
          }
        : null;
    });
    expect(styleInfo).toEqual({ inContainer: true, scoped: true });

    // ...so its body rule never reaches the main realm
    const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bodyBg).not.toBe(INJECTED);
  });

  test('an app wrapping its own appendChild keeps its patch effective while styles stay piped and scoped', async ({
    page,
  }) => {
    const HEAD = 'rgb(61, 62, 63)';
    const BODY = 'rgb(71, 72, 73)';

    await loadApp(page, 'sub-classic-patched-append', { sandbox: { styleIsolation: true } });

    // the app wrapped the document.head/body appendChild it sees before injecting its styles —
    // the sandbox pipeline must run *underneath* that wrapper, not bypass it: both insertions
    // were observed by the app's own patch logic
    await expect(page.getByTestId('patched-append-observed')).toHaveText('head:style,body:style');

    // and delegating to the wrapped original still routed both styles through the pipeline
    const container = page.locator('[data-name="sub-classic-patched-append"]');
    const headStyle = container.locator(':scope > qiankun-head > style[data-testid="patched-append-head-style"]');
    const bodyStyle = container.locator(':scope > style[data-testid="patched-append-body-style"]');
    await expect(headStyle).toHaveCount(1);
    await expect(bodyStyle).toHaveCount(1);
    const scopedStyles = await Promise.all(
      [headStyle, bodyStyle].map((style) =>
        style.evaluate((element) => (element.textContent ?? '').trim().startsWith('@scope')),
      ),
    );
    expect(scopedStyles).toEqual([true, true]);

    await expect(page.getByTestId('patched-append-head-target')).toHaveCSS('color', HEAD);
    await expect(page.getByTestId('patched-append-body-target')).toHaveCSS('color', BODY);
  });

  test('a dynamically injected chunk-CSS link fires its load event and stays scoped', async ({ page }) => {
    const LAZY = 'rgb(4, 5, 6)';

    await loadApp(page, 'sub-classic-multiscript', { sandbox: { styleIsolation: true } });

    // the app resolves its "chunk CSS loaded" promise on the link's own load event
    // (the mini-css-extract-plugin pattern) — the transpiled link must keep firing it
    await expect(page.getByTestId('lazy-css-status')).toHaveText('lazy-css:loaded');

    // the link kept its identity (attributes survive) and now carries the scoped blob stylesheet
    const href = await page.getByTestId('lazy-link').getAttribute('href');
    expect(href).toMatch(/^blob:/);

    // the scoped css applies inside the container...
    await expect(page.getByTestId('lazy-css-status')).toHaveCSS('color', LAZY);
    // ...while its body rule never reaches the main realm
    const bodyBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bodyBg).not.toBe(LAZY);
  });

  test('delayed CSS @import inside an isolated style neither flashes host styles mid-flight nor leaks once resolved', async ({
    page,
  }) => {
    const TARGET_COLOR = 'rgb(12, 134, 56)';
    const LOCAL_COLOR = 'rgb(22, 33, 44)';
    let releaseImportCss!: () => void;
    let markImportRequested!: () => void;
    const importRequested = new Promise<void>((resolve) => {
      markImportRequested = resolve;
    });
    const importGate = new Promise<void>((resolve) => {
      releaseImportCss = resolve;
    });

    await page.route('**/async-import-extra.css', async (route) => {
      markImportRequested();
      await importGate;
      await route.continue();
    });

    const loadPromise = loadApp(page, 'sub-classic-async-import', { sandbox: { styleIsolation: true } });
    try {
      await importRequested;

      // While @import is still pending, synchronous text clearing must suppress even local
      // leaking rules (#main-title { color: rgb(255, 0, 0) }) and local target rules mid-flight
      await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);
      await expect(page.getByTestId('async-import-local')).not.toHaveCSS('color', LOCAL_COLOR);
      const midFlightCss = await page
        .locator('[data-name="sub-classic-async-import"] [data-testid="async-import-style"]')
        .textContent();
      expect(midFlightCss ?? '').toBe('');
    } finally {
      releaseImportCss();
    }

    expect(await loadPromise).toBe('MOUNTED');
    await expect(page.getByTestId('async-import-target')).toHaveCSS('color', TARGET_COLOR);
    await expect(page.getByTestId('async-import-local')).toHaveCSS('color', LOCAL_COLOR);
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);
  });

  test('app appendChild wrapper survives observer ticks, leaves host head intact, and retained sandbox views do not hijack successor owners after unload', async ({
    page,
  }) => {
    const LATE = 'rgb(81, 82, 83)';

    await page.evaluate(async () => {
      (window as unknown as { __RETAINED_APP1_HELPERS__?: unknown }).__RETAINED_APP1_HELPERS__ = undefined;
      await (window as unknown as E2EWindow).__E2E__.load(
        'sub-classic-patched-append',
        { sandbox: { styleIsolation: true } },
        'app1-head',
        {
          onRetainedHelpers: (helpers: unknown) => {
            (window as unknown as { __RETAINED_APP1_HELPERS__?: unknown }).__RETAINED_APP1_HELPERS__ = helpers;
          },
        },
        'shared-head-container',
      );
    });
    await page.getByTestId('patched-append-late-btn').click();

    await expect(page.getByTestId('patched-append-observed')).toHaveText('head:style,body:style,head:style');
    const container = page.locator('#container-shared-head-container');
    const lateStyle = container.locator('qiankun-head > style[data-testid="patched-append-late-style"]');
    await expect(lateStyle).toHaveCount(1);
    expect(await lateStyle.evaluate((el) => (el.textContent ?? '').trim().startsWith('@scope'))).toBe(true);
    await expect(page.getByTestId('patched-append-late-target')).toHaveCSS('color', LATE);
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);

    expect(await unmountApp(page, 'app1-head')).toBe('NOT_MOUNTED');

    // Host document.head appendChild works natively after sandbox unmount without diversion into qiankun-head
    const hostAppendedInDocumentHead = await page.evaluate(() => {
      const style = document.createElement('style');
      style.dataset.testid = 'host-post-unmount-style';
      style.textContent = '#main-title { font-style: italic; }';
      document.head.appendChild(style);
      const inRealHead = style.parentElement === document.head;
      style.remove();
      return inRealHead;
    });
    expect(hostAppendedInDocumentHead).toBe(true);

    // Terminal unload revokes App 1's retained documentView and hands container cleanly to a new owner
    await page.evaluate(() => (window as unknown as E2EWindow).__E2E__.unload('app1-head'));
    await loadApp(
      page,
      'sub-classic',
      { sandbox: { styleIsolation: true } },
      'app2-owner',
      undefined,
      'shared-head-container',
    );

    const postUnloadChecks = await page.evaluate(() => {
      const helpers = (
        window as unknown as {
          __RETAINED_APP1_HELPERS__: {
            readDocHead(): unknown;
            appendViaDoc(id: string, css: string): void;
          };
        }
      ).__RETAINED_APP1_HELPERS__;

      let readDocHeadThrew = false;
      try {
        helpers.readDocHead();
      } catch {
        readDocHeadThrew = true;
      }

      let appendViaDocThrew = false;
      try {
        helpers.appendViaDoc('stale-app1-hijack', '#main-title { color: rgb(255, 0, 0); }');
      } catch {
        appendViaDocThrew = true;
      }

      return {
        readDocHeadThrew,
        appendViaDocThrew,
        staleStyleCount: document.querySelectorAll('[data-testid="stale-app1-hijack"]').length,
      };
    });

    expect(postUnloadChecks).toEqual({
      readDocHeadThrew: true,
      appendViaDocThrew: true,
      staleStyleCount: 0,
    });
    await expect(page.getByTestId('classic-title')).toHaveText('classic mounted');
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);
  });

  test('concurrent sibling @import rules are prefetched in parallel and preserve document cascade order', async ({
    page,
  }) => {
    const SLOW_COLOR = 'rgb(200, 10, 10)';
    const FAST_COLOR = 'rgb(10, 140, 20)';
    const baseEntry = SUB_APP_ENTRIES['sub-classic'];
    const styleUrl = new URL('/style.css', baseEntry).href;
    const slowUrl = new URL('/slow.css', baseEntry).href;
    const fastUrl = new URL('/fast.css', baseEntry).href;

    let markSlowRequested!: () => void;
    let markFastRequested!: () => void;
    let releaseSlow!: () => void;
    let releaseFast!: () => void;
    const slowRequested = new Promise<void>((resolve) => {
      markSlowRequested = resolve;
    });
    const fastRequested = new Promise<void>((resolve) => {
      markFastRequested = resolve;
    });
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fastGate = new Promise<void>((resolve) => {
      releaseFast = resolve;
    });

    const responseOrder: string[] = [];

    await page.route(styleUrl, async (route) => {
      await route.fulfill({
        contentType: 'text/css',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: `@import url('./slow.css');\n@import './fast.css';`,
      });
    });

    await page.route(slowUrl, async (route) => {
      markSlowRequested();
      await slowGate;
      responseOrder.push('slow');
      await route.fulfill({
        contentType: 'text/css',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: `
          h1 { color: ${SLOW_COLOR}; }
          [data-testid="classic-title"] { letter-spacing: 3px; }
          #main-title { color: ${SLOW_COLOR}; }
        `,
      });
    });

    await page.route(fastUrl, async (route) => {
      markFastRequested();
      await fastGate;
      responseOrder.push('fast');
      await route.fulfill({
        contentType: 'text/css',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: `
          h1 { color: ${FAST_COLOR}; }
          #main-title { color: ${FAST_COLOR}; }
        `,
      });
    });

    const loadPromise = loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });
    try {
      // Holding slow.css until fast.css is also observed proves both sibling @import
      // requests were dispatched concurrently rather than serially.
      await Promise.all([slowRequested, fastRequested]);

      // Deliver fast.css first and confirm the browser receives it before releasing slow.css.
      const fastResponse = page.waitForResponse(fastUrl);
      releaseFast();
      await fastResponse;
      releaseSlow();
    } finally {
      releaseFast();
      releaseSlow();
    }

    expect(await loadPromise).toBe('MOUNTED');
    expect(responseOrder).toEqual(['fast', 'slow']);

    // fast.css is imported second in document order, so its color wins even though slow.css arrived later.
    await expect(page.getByTestId('classic-title')).toHaveCSS('color', FAST_COLOR);
    // Non-conflicting rules from slow.css are still applied.
    await expect(page.getByTestId('classic-title')).toHaveCSS('letter-spacing', '3px');
    // Neither imported stylesheet leaks outside the app container.
    await expect(page.locator('#main-title')).toHaveCSS('color', BLUE);
  });

  test('Tailwind escaped selectors, iconfont fast-path, mixed CSS, and CSS-in-JS warm remount stay isolated without double-wrapping', async ({
    page,
  }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });

    await page.evaluate(() => {
      const container = document.querySelector('[data-name="sub-classic"]')!;
      const head = container.querySelector('qiankun-head')!;

      // Pure Tailwind + iconfont stylesheet (no animation/keyframes tokens -> fast-path).
      const fastPathStyle = document.createElement('style');
      fastPathStyle.dataset.testid = 'tw-iconfont-fastpath';
      fastPathStyle.textContent = String.raw`
        .hover\:bg-blue-500 { background-color: rgb(59, 130, 246); }
        .w-1\/2 { width: 50%; }
        .content-\[\'a\'\] { color: rgb(15, 118, 110); }
        .icon-home::before { content: "\e600"; }
      `;
      head.appendChild(fastPathStyle);

      // Mixed stylesheet combining Tailwind escaped selectors, iconfont, and real animations.
      const mixedStyle = document.createElement('style');
      mixedStyle.dataset.testid = 'tw-iconfont-mixed';
      mixedStyle.textContent = String.raw`
        @keyframes twPulse { from { opacity: 0.4; } to { opacity: 0.4; } }
        .hover\:bg-blue-500.tw-mixed { animation: twPulse 10s paused both; }
        .icon-mixed::before { content: "\e601"; }
      `;
      head.appendChild(mixedStyle);

      // CSS-in-JS (empty textContent + CSSOM insertRule) with plain, animated, and already-@scope rules.
      const cssomStyle = document.createElement('style');
      cssomStyle.dataset.testid = 'cssinjs-cssom-remount';
      head.appendChild(cssomStyle);
      cssomStyle.sheet!.insertRule(String.raw`.w-1\/2 { border-top: 3px solid rgb(12, 34, 56); }`, 0);
      cssomStyle.sheet!.insertRule('.tw-cssom-anim { animation: twPulse 10s paused both; }', 1);
      cssomStyle.sheet!.insertRule(
        String.raw`@scope ([data-name="sub-classic"]) { .hover\:bg-blue-500 { letter-spacing: 4px; } }`,
        2,
      );
    });

    const probeAndMeasure = () =>
      page.evaluate(() => {
        const container = document.querySelector('[data-name="sub-classic"]')!;
        const head = container.querySelector('qiankun-head')!;

        const ensureProbes = (parent: Element, marker: string) => {
          let wrapper = parent.querySelector<HTMLElement>(`[data-testid="${marker}"]`);
          if (!wrapper) {
            wrapper = document.createElement('div');
            wrapper.dataset.testid = marker;
            wrapper.style.width = '200px';
            wrapper.innerHTML = [
              `<div class="hover:bg-blue-500" data-probe="hover-bg">hover</div>`,
              `<div class="w-1/2" data-probe="w-half">half</div>`,
              `<span class="content-['a']" data-probe="content-a">content</span>`,
              `<span class="icon-home" data-probe="icon-home"></span>`,
              `<div class="hover:bg-blue-500 tw-mixed" data-probe="tw-mixed">mixed</div>`,
              `<span class="icon-mixed" data-probe="icon-mixed"></span>`,
              `<div class="tw-cssom-anim" data-probe="cssom-anim">anim</div>`,
            ].join('');
            parent.appendChild(wrapper);
          }
          return wrapper;
        };

        const readProbes = (wrapper: HTMLElement) => {
          const hoverBg = wrapper.querySelector('[data-probe="hover-bg"]')!;
          const wHalf = wrapper.querySelector('[data-probe="w-half"]')!;
          const contentA = wrapper.querySelector('[data-probe="content-a"]')!;
          const iconHome = wrapper.querySelector('[data-probe="icon-home"]')!;
          const twMixed = wrapper.querySelector('[data-probe="tw-mixed"]')!;
          const iconMixed = wrapper.querySelector('[data-probe="icon-mixed"]')!;
          const cssomAnim = wrapper.querySelector('[data-probe="cssom-anim"]')!;
          return {
            hoverBgColor: getComputedStyle(hoverBg).backgroundColor,
            hoverLetterSpacing: getComputedStyle(hoverBg).letterSpacing,
            halfWidth: getComputedStyle(wHalf).width,
            halfBorderTop: getComputedStyle(wHalf).borderTopWidth,
            contentColor: getComputedStyle(contentA).color,
            iconHomeBefore: getComputedStyle(iconHome, '::before').content,
            mixedAnimations: twMixed.getAnimations().map((a) => (a as CSSAnimation).animationName),
            mixedOpacity: getComputedStyle(twMixed).opacity,
            iconMixedBefore: getComputedStyle(iconMixed, '::before').content,
            cssomAnimations: cssomAnim.getAnimations().map((a) => (a as CSSAnimation).animationName),
          };
        };

        const subWrapper = ensureProbes(container, 'tw-sub-probes');
        const hostWrapper = ensureProbes(document.body, 'tw-host-probes');

        const fastPathStyle = head.querySelector<HTMLStyleElement>('[data-testid="tw-iconfont-fastpath"]');
        const mixedStyle = head.querySelector<HTMLStyleElement>('[data-testid="tw-iconfont-mixed"]');
        const cssomStyle = head.querySelector<HTMLStyleElement>('[data-testid="cssinjs-cssom-remount"]');
        const cssomRuleTexts = cssomStyle?.sheet ? Array.from(cssomStyle.sheet.cssRules, (r) => r.cssText) : [];

        return {
          sub: readProbes(subWrapper),
          host: readProbes(hostWrapper),
          fastPathScopeCount: fastPathStyle?.textContent.match(/@scope/g)?.length ?? 0,
          mixedScopeCount: mixedStyle?.textContent.match(/@scope/g)?.length ?? 0,
          cssomRuleCount: cssomRuleTexts.length,
          cssomRuleScopeCounts: cssomRuleTexts.map((text) => text.match(/@scope/g)?.length ?? 0),
        };
      });

    const expected = {
      sub: {
        hoverBgColor: 'rgb(59, 130, 246)',
        hoverLetterSpacing: '4px',
        halfWidth: '100px',
        halfBorderTop: '3px',
        contentColor: 'rgb(15, 118, 110)',
        iconHomeBefore: '"\uE600"',
        mixedAnimations: ['__qk_sub-classic_twPulse'],
        mixedOpacity: '0.4',
        iconMixedBefore: '"\uE601"',
        cssomAnimations: ['__qk_sub-classic_twPulse'],
      },
      host: {
        hoverBgColor: 'rgba(0, 0, 0, 0)',
        hoverLetterSpacing: 'normal',
        halfWidth: '200px',
        halfBorderTop: '0px',
        contentColor: 'rgb(0, 0, 0)',
        iconHomeBefore: 'none',
        mixedAnimations: [],
        mixedOpacity: '1',
        iconMixedBefore: 'none',
        cssomAnimations: [],
      },
      fastPathScopeCount: 1,
      mixedScopeCount: 1,
      cssomRuleCount: 3,
      cssomRuleScopeCounts: [1, 1, 1],
    };

    expect(await probeAndMeasure()).toEqual(expected);

    // Warm remount twice: recorded text and CSSOM sheets replay without double-wrapping @scope.
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await unmountApp(page, 'sub-classic');
      await remountApp(page, 'sub-classic');
      expect(await probeAndMeasure()).toEqual(expected);
    }
  });
});
