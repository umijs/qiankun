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
        String.raw`@scope ([data-qk-scope="sub-classic"], [data-qk-portal="sub-classic"]) to ([data-qk-scope]:not([data-qk-scope="sub-classic"])) { .hover\:bg-blue-500 { letter-spacing: 4px; } }`,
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

  test('modern UI CSS semantics: Tailwind v4 @property/@layer, AntD :root/html.dark/Portal, SVG url(#clip0), and incremental style TextNode', async ({
    page,
  }) => {
    await loadApp(page, 'sub-classic', { sandbox: { styleIsolation: true } });

    await page.evaluate(() => {
      const container = document.querySelector('[data-name="sub-classic"]')!;
      const head = container.querySelector('qiankun-head')!;

      // Tailwind v4 (@property + statement @layer + block @layer) + AntD 5 (:root + html.dark + html[data-theme="dark"])
      // + SVG internal fragment url(#clip0) + fake rules inside comments/strings.
      const ecoStyle = document.createElement('style');
      ecoStyle.dataset.testid = 'ecosystem-style';
      ecoStyle.textContent = `
        /* @import "https://blocked.example/fake.css"; @font-face { font-family: "Fake"; } */
        @layer properties;
        @layer theme, base, utilities;
        @property --tw-accent {
          syntax: "<color>";
          inherits: false;
          initial-value: rgb(99, 102, 241);
        }
        @layer utilities {
          .tw-layer-probe { color: rgb(16, 185, 129); }
        }
        @layer base {
          .tw-layer-probe { color: rgb(239, 68, 68); }
        }
        :root, :host {
          --ant-bg: rgb(250, 250, 250);
          --ant-fg: rgb(30, 30, 30);
        }
        html.dark {
          --ant-bg: rgb(20, 20, 20);
          --ant-fg: rgb(245, 245, 245);
        }
        .ant-card {
          background-color: var(--ant-bg);
          color: var(--ant-fg);
          border: 1px solid rgb(200, 200, 200);
          content: "url(#fake) @property --x {}";
        }
        html.dark .ant-card {
          border-color: rgb(56, 189, 248);
        }
        html[data-theme="dark"] .ant-btn {
          background-color: rgb(37, 99, 235);
        }
        .svg-probe {
          clip-path: url(#qk-clip0);
          filter: url("#qk-filter0");
        }
        .prop-probe {
          color: var(--tw-accent);
        }
      `;
      head.appendChild(ecoStyle);

      // Late statement `@layer` placed after a block `@layer` must keep document cascade order
      // (`late-utilities` wins over `late-base`, never inverted by hoisting above `@scope`).
      const lateLayerStyle = document.createElement('style');
      lateLayerStyle.dataset.testid = 'late-layer-style';
      lateLayerStyle.textContent = `
        @layer late-base { .late-layer-probe { color: rgb(255, 0, 0); } }
        @layer late-utilities;
        @layer late-utilities { .late-layer-probe { color: rgb(0, 0, 255); } }
      `;
      head.appendChild(lateLayerStyle);

      // styled-components / emotion dev-mode incremental TextNode writes on an already-mounted <style>.
      const devStyle = document.createElement('style');
      devStyle.dataset.testid = 'dev-textnode-style';
      head.appendChild(devStyle);
      devStyle.appendChild(document.createTextNode('.dev-node-1 { color: rgb(147, 51, 234); }'));
      devStyle.appendChild(document.createTextNode('h1 { text-decoration-line: underline; }'));

      // Incremental textContent += must keep both old and new rules working (no nested same-@scope).
      const incStyle = document.createElement('style');
      incStyle.dataset.testid = 'inc-textcontent-style';
      head.appendChild(incStyle);
      incStyle.textContent = '.inc-old { color: rgb(12, 74, 110); }';
      incStyle.textContent += '.inc-new { background-color: rgb(254, 240, 138); }';

      // Mount probes inside micro-app container, inside a body Portal, and in host.
      const subMount = document.createElement('div');
      subMount.dataset.testid = 'eco-sub';
      subMount.innerHTML = `
        <svg width="0" height="0">
          <defs>
            <clipPath id="qk-clip0"><rect width="10" height="10" /></clipPath>
            <filter id="qk-filter0"><feGaussianBlur stdDeviation="1" /></filter>
          </defs>
        </svg>
        <div class="tw-layer-probe" data-p="layer">layer</div>
        <div class="late-layer-probe" data-p="lateLayer">late-layer</div>
        <div class="prop-probe" data-p="prop">prop</div>
        <div class="ant-card" data-p="card">card</div>
        <button class="ant-btn" data-p="btn">btn</button>
        <div class="svg-probe" data-p="svg">svg</div>
        <div class="dev-node-1" data-p="dev1">dev1</div>
        <div class="inc-old inc-new" data-p="inc">inc</div>
      `;
      container.appendChild(subMount);

      const portal = document.createElement('div');
      portal.dataset.testid = 'eco-portal';
      portal.setAttribute('data-qk-portal', 'sub-classic');
      portal.innerHTML = `
        <div class="ant-card" data-p="card">portal-card</div>
        <button class="ant-btn" data-p="btn">portal-btn</button>
        <div class="dev-node-1" data-p="dev1">portal-dev1</div>
      `;
      document.body.appendChild(portal);

      const hostProbe = document.createElement('div');
      hostProbe.dataset.testid = 'eco-host';
      hostProbe.innerHTML = `
        <div class="tw-layer-probe" data-p="layer">host-layer</div>
        <div class="ant-card" data-p="card">host-card</div>
        <div class="dev-node-1" data-p="dev1">host-dev1</div>
      `;
      document.body.appendChild(hostProbe);
    });

    const readState = () =>
      page.evaluate(() => {
        const q = (rootTestId: string, probe: string) =>
          getComputedStyle(document.querySelector(`[data-testid="${rootTestId}"] [data-p="${probe}"]`)!);
        return {
          sub: {
            layerColor: q('eco-sub', 'layer').color,
            lateLayerColor: q('eco-sub', 'lateLayer').color,
            propColor: q('eco-sub', 'prop').color,
            cardBg: q('eco-sub', 'card').backgroundColor,
            cardFg: q('eco-sub', 'card').color,
            cardBorder: q('eco-sub', 'card').borderTopColor,
            btnBg: q('eco-sub', 'btn').backgroundColor,
            svgClipPath: q('eco-sub', 'svg').clipPath,
            svgFilter: q('eco-sub', 'svg').filter,
            dev1Color: q('eco-sub', 'dev1').color,
            incColor: q('eco-sub', 'inc').color,
            incBg: q('eco-sub', 'inc').backgroundColor,
          },
          portal: {
            cardBg: q('eco-portal', 'card').backgroundColor,
            cardFg: q('eco-portal', 'card').color,
            cardBorder: q('eco-portal', 'card').borderTopColor,
            btnBg: q('eco-portal', 'btn').backgroundColor,
            dev1Color: q('eco-portal', 'dev1').color,
          },
          host: {
            layerColor: q('eco-host', 'layer').color,
            cardBg: q('eco-host', 'card').backgroundColor,
            dev1Color: q('eco-host', 'dev1').color,
            titleDecor: getComputedStyle(document.querySelector('#main-title')!).textDecorationLine,
          },
        };
      });

    try {
      // Light mode assertions
      const light = await readState();
      expect(light.sub.layerColor).toBe('rgb(16, 185, 129)');
      expect(light.sub.lateLayerColor).toBe('rgb(0, 0, 255)');
      expect(light.sub.propColor).toBe('rgb(99, 102, 241)');
      expect(light.sub.cardBg).toBe('rgb(250, 250, 250)');
      expect(light.sub.cardFg).toBe('rgb(30, 30, 30)');
      expect(light.sub.cardBorder).toBe('rgb(200, 200, 200)');
      expect(light.sub.svgClipPath).toBe('url("#qk-clip0")');
      expect(light.sub.svgFilter).toBe('url("#qk-filter0")');
      expect(light.sub.dev1Color).toBe('rgb(147, 51, 234)');
      expect(light.sub.incColor).toBe('rgb(12, 74, 110)');
      expect(light.sub.incBg).toBe('rgb(254, 240, 138)');
      // Portal inherits :root tokens & scoped styles
      expect(light.portal.cardBg).toBe('rgb(250, 250, 250)');
      expect(light.portal.cardFg).toBe('rgb(30, 30, 30)');
      expect(light.portal.dev1Color).toBe('rgb(147, 51, 234)');
      // Host stays completely unaffected
      expect(light.host.layerColor).toBe('rgb(0, 0, 0)');
      expect(light.host.cardBg).toBe('rgba(0, 0, 0, 0)');
      expect(light.host.dev1Color).toBe('rgb(0, 0, 0)');
      expect(light.host.titleDecor).toBe('none');

      // Switch host <html> to dark mode (class="dark" + data-theme="dark")
      await page.evaluate(() => {
        document.documentElement.classList.add('dark');
        document.documentElement.setAttribute('data-theme', 'dark');
      });

      const dark = await readState();
      expect(dark.sub.cardBg).toBe('rgb(20, 20, 20)');
      expect(dark.sub.cardFg).toBe('rgb(245, 245, 245)');
      expect(dark.sub.cardBorder).toBe('rgb(56, 189, 248)');
      expect(dark.sub.btnBg).toBe('rgb(37, 99, 235)');
      expect(dark.portal.cardBg).toBe('rgb(20, 20, 20)');
      expect(dark.portal.cardFg).toBe('rgb(245, 245, 245)');
      expect(dark.portal.cardBorder).toBe('rgb(56, 189, 248)');
      expect(dark.portal.btnBg).toBe('rgb(37, 99, 235)');
      expect(dark.host.cardBg).toBe('rgba(0, 0, 0, 0)');
    } finally {
      await page.evaluate(() => {
        document.documentElement.classList.remove('dark');
        document.documentElement.removeAttribute('data-theme');
        document.querySelector('[data-testid="eco-portal"]')?.remove();
        document.querySelector('[data-testid="eco-host"]')?.remove();
      });
    }
  });

  test('donut @scope blocks outer styles from leaking into nested micro-app without punching holes on business data-name elements', async ({
    page,
  }) => {
    await loadApp(page, 'sub-nested', { sandbox: { styleIsolation: true } });

    const colors = await page.evaluate(() => {
      const outer = document.querySelector('[data-name="sub-nested"]')!;
      const inner = document.querySelector('[data-name="nested-inner"]')!;

      // Inject an outer app style that targets `.donut-probe`.
      const outerStyle = document.createElement('style');
      outerStyle.textContent = '.donut-probe { color: rgb(220, 38, 38); }';
      outer.querySelector(':scope > qiankun-head')!.appendChild(outerStyle);

      // Business DOM inside outer carrying `data-name="header"` must NOT be excluded by donut limit.
      const bizHeader = document.createElement('div');
      bizHeader.setAttribute('data-name', 'header');
      const bizTarget = document.createElement('span');
      bizTarget.className = 'donut-probe';
      bizTarget.textContent = 'business header';
      bizHeader.appendChild(bizTarget);
      outer.appendChild(bizHeader);

      // Inner micro-app DOM carrying `data-qk-scope="nested-inner"` MUST be excluded from outer's scope.
      const innerTarget = document.createElement('span');
      innerTarget.className = 'donut-probe';
      innerTarget.textContent = 'inner app';
      inner.appendChild(innerTarget);

      return {
        outerScopeAttr: outer.getAttribute('data-qk-scope'),
        innerScopeAttr: inner.getAttribute('data-qk-scope'),
        bizColor: getComputedStyle(bizTarget).color,
        innerColor: getComputedStyle(innerTarget).color,
      };
    });

    expect(colors).toEqual({
      outerScopeAttr: 'sub-nested',
      innerScopeAttr: 'nested-inner',
      bizColor: 'rgb(220, 38, 38)',
      innerColor: 'rgb(0, 0, 0)',
    });
  });
});
