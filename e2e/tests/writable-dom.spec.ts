import { expect, test } from '@playwright/test';

type WritableDomWindow = {
  __WRITABLE_DOM_UNDER_TEST__: (
    target: ParentNode,
    previousSibling?: ChildNode | null,
    assetTransformer?: <T extends Node>(clone: T) => T,
  ) => {
    write(html: string): void;
    abort(err: Error): void;
    close(): Promise<void>;
  };
};

test.describe('writable-dom inline text (real browser)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/writable-dom.html');
  });

  for (const tag of ['style', 'script']) {
    for (const layout of ['complete', 'split', 'unterminated']) {
      test(`${tag} keeps one text node after ${layout} writes and close`, async ({ page }) => {
        const result = await page.evaluate(
          async ({ tag, layout }) => {
            const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
            const target = document.body.appendChild(document.createElement('div'));
            target.id = 'inline-text';
            target.dataset.runs = '0';
            const text =
              tag === 'style' ? '.probe{color:red}' : 'document.querySelector("#inline-text").dataset.runs++;';
            const chunks =
              layout === 'split'
                ? [`<${tag}>${text.slice(0, 5)}`, `${text.slice(5)}</${tag}>`]
                : [`<${tag}>${text}${layout === 'complete' ? `</${tag}>` : ''}`];
            const sink = writableDOM(target);
            for (const chunk of chunks) sink.write(chunk);
            sink.write('');
            await sink.close();
            const element = target.querySelector(tag)!;
            return {
              text: element.textContent,
              expected: text,
              children: element.childNodes.length,
              runs: target.dataset.runs,
            };
          },
          { tag, layout },
        );
        expect(result.text).toBe(result.expected);
        expect(result.children).toBe(1);
        expect(result.runs).toBe(tag === 'script' ? '1' : '0');
      });
    }
  }

  for (const scoped of [false, true]) {
    for (const [name, chunks] of [
      ['complete', ['<style>/*</div>*/.probe{color:red}</style>']],
      ['unfinished-rule', ['<style>/*</div>*/.probe{', 'color:red}</style>']],
      ['closing-tag-in-comment', ['<style>/*</div>', '*/.probe{color:red}</style>']],
    ] as const) {
      test(`preserves ${scoped ? 'scoped' : 'raw'} growing style text: ${name}`, async ({ page }) => {
        const result = await page.evaluate(
          async ({ scoped, chunks }) => {
            const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
            const { transpileAssets } = (
              window as unknown as {
                __STYLE_ASSETS_UNDER_TEST__: typeof import('@qiankunjs/shared');
              }
            ).__STYLE_ASSETS_UNDER_TEST__;
            const target = document.body.appendChild(document.createElement('div'));
            target.id = 'growing-style';
            target.innerHTML = '<span class="probe">inside</span>';
            const outside = document.body.appendChild(document.createElement('span'));
            outside.className = 'probe';
            const outsideColor = getComputedStyle(outside).color;
            const sink = writableDOM(
              target,
              null,
              scoped
                ? (node) =>
                    transpileAssets(node, document.baseURI, {
                      fetch: window.fetch,
                      styleIsolation: { appName: 'growing-style', scopeRoot: '#growing-style' },
                    })
                : undefined,
            );
            for (const chunk of chunks) sink.write(chunk);
            sink.write('');
            await sink.close();
            const style = target.querySelector('style')!;
            return {
              text: style.textContent,
              children: style.childNodes.length,
              inside: getComputedStyle(target.querySelector('.probe')!).color,
              outside: getComputedStyle(outside).color,
              outsideColor,
            };
          },
          { scoped, chunks },
        );
        expect(result.text).toBe(
          scoped ? '@scope (#growing-style) {\n/*</div>*/.probe{color:red}\n}' : '/*</div>*/.probe{color:red}',
        );
        expect(result.children).toBe(1);
        expect(result.inside).toBe('rgb(255, 0, 0)');
        expect(result.outside).toBe(scoped ? result.outsideColor : 'rgb(255, 0, 0)');
      });
    }
  }

  test('holds incomplete async style text until closing tag without duplicate transforms or losing isolation', async ({
    page,
  }) => {
    await page.evaluate(async () => {
      const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
      const { transpileAssets } = (
        window as unknown as {
          __STYLE_ASSETS_UNDER_TEST__: typeof import('@qiankunjs/shared');
        }
      ).__STYLE_ASSETS_UNDER_TEST__;
      const target = document.body.appendChild(document.createElement('div'));
      target.id = 'async-growth';
      target.innerHTML = '<span class="probe">inside</span>';
      const outside = document.body.appendChild(document.createElement('span'));
      outside.id = 'outside-growth';
      outside.className = 'probe';
      const releases: Array<() => void> = [];
      let fetches = 0;
      const fetchCSS: typeof fetch = async () => {
        fetches++;
        await new Promise<void>((resolve) => releases.push(resolve));
        return new Response('.resolved { color: green; }');
      };
      const sink = writableDOM(target, null, (node) =>
        transpileAssets(node, document.baseURI, {
          fetch: fetchCSS,
          styleIsolation: { appName: 'async-growth', scopeRoot: '#async-growth' },
        }),
      );
      sink.write('<style>@import "theme.css";/*</div>');
      const midHasText = target.querySelector('style')!.firstChild !== null;
      const midFetches = fetches;
      sink.write('*/.probe{color:red}</style>');
      const text = target.querySelector('style')!.firstChild as Text;
      sink.write('');
      await sink.close();
      Object.assign(window, {
        __asyncGrowth: {
          midHasText,
          midFetches,
          text,
          outsideColor: getComputedStyle(outside).color,
          fetches: () => fetches,
          release: () => releases.forEach((resolve) => resolve()),
        },
      });
    });
    await expect(page.locator('#async-growth style')).toHaveText('');
    await page.evaluate(() => (window as unknown as { __asyncGrowth: { release(): void } }).__asyncGrowth.release());
    await expect(page.locator('#async-growth .probe')).toHaveCSS('color', 'rgb(255, 0, 0)');
    const result = await page.evaluate(() => {
      const { midHasText, midFetches, text, outsideColor, fetches } = (
        window as unknown as {
          __asyncGrowth: {
            midHasText: boolean;
            midFetches: number;
            text: Text;
            outsideColor: string;
            fetches(): number;
          };
        }
      ).__asyncGrowth;
      const style = document.querySelector('#async-growth style')!;
      return {
        midHasText,
        midFetches,
        text: style.textContent,
        children: style.childNodes.length,
        sameText: style.firstChild === text,
        fetches: fetches(),
        outside: getComputedStyle(document.querySelector('#outside-growth')!).color,
        outsideColor,
      };
    });
    expect(result.midHasText).toBe(false);
    expect(result.midFetches).toBe(0);
    expect(result.text).toContain('@scope (#async-growth)');
    expect(result.text).toContain('.resolved');
    expect(result.children).toBe(1);
    expect(result.sameText).toBe(true);
    expect(result.fetches).toBe(1);
    expect(result.outside).toBe(result.outsideColor);
  });

  test('moves stable async style text, preserves siblings, and respects disposal and removal', async ({ page }) => {
    await page.evaluate(() => {
      const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
      const { transpileAssets, disposeCompartmentAssets } = (
        window as unknown as {
          __STYLE_ASSETS_UNDER_TEST__: typeof import('@qiankunjs/shared');
        }
      ).__STYLE_ASSETS_UNDER_TEST__;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const styles: HTMLStyleElement[] = [];
      const texts: Text[] = [];
      for (const mode of ['disposed', 'removed-text', 'removed-host', 'live']) {
        const target = document.createElement('div');
        target.id = mode;
        document.body.append(target);
        const fetchCSS: typeof fetch = async () => {
          await gate;
          return new Response('.resolved { color: green; }');
        };
        const sink = writableDOM(target, null, (node) =>
          transpileAssets(node, document.baseURI, {
            fetch: fetchCSS,
            styleIsolation: { appName: mode, scopeRoot: `#${mode}` },
          }),
        );
        sink.write('<style>@import "theme.css";</style>');
        void sink.close();
        const style = target.querySelector('style')!;
        const text = style.firstChild as Text;
        styles.push(style);
        texts.push(text);
        style.append(document.createTextNode('.app-added { color: blue; }'));
        if (mode === 'disposed') disposeCompartmentAssets(fetchCSS);
        if (mode === 'removed-text') text.remove();
        if (mode === 'removed-host') style.remove();
      }
      Object.assign(window, { __styleResult: { styles, texts, release } });
    });
    const before = await page.locator('#live style').textContent();
    expect(before).toBe('.app-added { color: blue; }');
    await page.evaluate(() => (window as unknown as { __styleResult: { release(): void } }).__styleResult.release());
    // All four transforms share the same explicit fetch barrier; the live control
    // verifies completion rather than waiting an arbitrary amount of time.
    await expect.poll(() => page.locator('#live style').textContent()).toContain('.resolved');
    const result = await page.evaluate(() => {
      const { styles, texts } = (
        window as unknown as {
          __styleResult: { styles: HTMLStyleElement[]; texts: Text[] };
        }
      ).__styleResult;
      return {
        disposed: styles[0].textContent,
        removedText: styles[1].textContent,
        removedTextData: texts[1].data,
        removedHostConnected: styles[2].isConnected,
        resurrected: document.querySelector('#removed-host style') !== null,
        sameText: styles[3].firstChild === texts[3],
        live: styles[3].textContent,
      };
    });
    expect(result.disposed).toBe(before);
    expect(result.removedText).toBe(before);
    expect(result.removedTextData).toBe('');
    expect(result.removedHostConnected).toBe(false);
    expect(result.resurrected).toBe(false);
    expect(result.sameText).toBe(true);
    expect(result.live).toContain('@scope (#live)');
    expect(result.live).toContain(before);
  });

  test('allows a transformer to synchronously clear inline text', async ({ page }) => {
    const text = await page.evaluate(async () => {
      const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
      const target = document.createElement('div');
      document.body.append(target);
      const sink = writableDOM(target, null, (node) => {
        if (node.nodeName === 'STYLE') node.textContent = '';
        return node;
      });
      sink.write('<style>.old{color:red}</style>');
      await sink.close();
      return target.querySelector('style')!.textContent;
    });
    expect(text).toBe('');
  });

  test('waits for an inline script end tag even when a chunk ends with tag-like text', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
      const target = document.body.appendChild(document.createElement('div'));
      const values: string[] = [];
      let transformCount = 0;
      Object.assign(window, { __inlineScriptValues: values });

      const sink = writableDOM(target, null, (node) => {
        if (node.nodeName === 'SCRIPT' && node.textContent) {
          transformCount++;
          node.textContent = `window.__inlineScriptValues.push("wrapped");\n${node.textContent}`;
        }
        return node;
      });

      sink.write('<script>window.__inlineScriptValues.push("a");//</div>');
      const afterFirstChunk = [...values];
      const transformsAfterFirstChunk = transformCount;

      sink.write('\nwindow.__inlineScriptValues.push("b");</script>');
      const afterSecondChunk = [...values];
      const transformsAfterSecondChunk = transformCount;

      sink.write('');
      await sink.close();
      return {
        afterFirstChunk,
        transformsAfterFirstChunk,
        afterSecondChunk,
        transformsAfterSecondChunk,
        finalValues: [...values],
        finalTransforms: transformCount,
        finalText: target.querySelector('script')!.textContent,
      };
    });

    expect(result.afterFirstChunk).toEqual([]);
    expect(result.transformsAfterFirstChunk).toBe(0);
    expect(result.afterSecondChunk).toEqual(['wrapped', 'a', 'b']);
    expect(result.transformsAfterSecondChunk).toBe(1);
    expect(result.finalValues).toEqual(['wrapped', 'a', 'b']);
    expect(result.finalTransforms).toBe(1);
    expect(result.finalText).toContain('window.__inlineScriptValues.push("wrapped");');
  });

  test('handles split end tags, parent-closed scripts, foster-parented tables, and SVG scripts with comments', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
      const runCase = async (chunks: string[], checkMid?: () => unknown) => {
        const target = document.body.appendChild(document.createElement('div'));
        const values: string[] = [];
        Object.assign(window, { __caseValues: values });
        const sink = writableDOM(target);
        const mid: unknown[] = [];
        for (const chunk of chunks) {
          sink.write(chunk);
          if (checkMid) mid.push(checkMid());
        }
        await sink.close();
        target.remove();
        return { mid, final: [...values] };
      };

      const splitEndTag = await runCase(['<script>window.__caseValues.push("a")</scr', 'ipt>'], () => [
        ...(window as unknown as { __caseValues: string[] }).__caseValues,
      ]);
      const closedByParent = await runCase(['<div><script>window.__caseValues.push("a")</script></div>'], () => [
        ...(window as unknown as { __caseValues: string[] }).__caseValues,
      ]);
      const textEndsInGt = await runCase(
        ['<div><script><!--\nwindow.__caseValues.push("a");\n//--></script></div>', '<p>after</p>'],
        () => [...(window as unknown as { __caseValues: string[] }).__caseValues],
      );
      const fosterParented = await runCase(
        ['<table><div><script>window.__caseValues.push("a");', 'window.__caseValues.push("b")</script></div></table>'],
        () => [...(window as unknown as { __caseValues: string[] }).__caseValues],
      );
      const svgComment = await runCase(
        ['<svg><script>window.__caseValues.push("a");<!--c-->', 'window.__caseValues.push(', '"b")</script></svg>'],
        () => [...(window as unknown as { __caseValues: string[] }).__caseValues],
      );

      return { splitEndTag, closedByParent, textEndsInGt, fosterParented, svgComment };
    });

    expect(result.splitEndTag.mid).toEqual([[], ['a']]);
    expect(result.closedByParent.mid).toEqual([['a']]);
    expect(result.textEndsInGt.mid).toEqual([[], ['a']]);
    expect(result.fosterParented.mid).toEqual([[], ['a', 'b']]);
    expect(result.svgComment.mid).toEqual([[], [], ['a', 'b']]);
  });

  test('clears blocking stylesheet handlers on settlement and ignores sourceless img preloads', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const writableDOM = (window as unknown as WritableDomWindow).__WRITABLE_DOM_UNDER_TEST__;
      const target = document.body.appendChild(document.createElement('div'));
      target.id = 'blocking-cleanup';
      const cssUrl = URL.createObjectURL(new Blob(['.probe { color: rgb(1, 2, 3); }'], { type: 'text/css' }));
      const preloadHrefs: Array<string | null> = [];
      try {
        const sink = writableDOM(target, null, (node) => {
          if (node.nodeName === 'LINK') {
            const link = node as unknown as HTMLLinkElement;
            if (link.rel === 'preload') preloadHrefs.push(link.getAttribute('href'));
          }
          return node;
        });
        sink.write(`<link rel="stylesheet" href="${cssUrl}"><img data-src="lazy.png"><span class="done">ok</span>`);
        await sink.close();
        const link = target.querySelector('link[rel="stylesheet"]') as HTMLLinkElement;
        return {
          onloadCleared: link.onload === null,
          onerrorCleared: link.onerror === null,
          preloadHrefs,
          doneText: target.querySelector('.done')?.textContent,
        };
      } finally {
        URL.revokeObjectURL(cssUrl);
        target.remove();
      }
    });

    expect(result.doneText).toBe('ok');
    expect(result.onloadCleared).toBe(true);
    expect(result.onerrorCleared).toBe(true);
    expect(result.preloadHrefs).toEqual([]);
  });
});
