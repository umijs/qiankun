import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompartmentModuleFacade } from '../../esm-sandbox';
import transpileLink, { clearStylesheetCache } from '../link';
import { disposeCompartmentAssets } from '../script';
import type { AssetsTranspilerOpts } from '../types';

const baseURI = 'http://localhost:8000/';

const makeOpts = (overrides?: Partial<AssetsTranspilerOpts>): AssetsTranspilerOpts => ({
  fetch: window.fetch,
  ...overrides,
});

// Capture the blobs behind the object urls the transpiler creates, so tests can assert the
// @scope-wrapped CSS without needing the environment to actually load blob stylesheets
const blobsByUrl = new Map<string, Blob>();
const readBlobCss = async (link: HTMLElement): Promise<string> => {
  const href = link.getAttribute('href')!;
  const blob = blobsByUrl.get(href);
  if (!blob) throw new Error(`no blob captured for ${href}`);
  return blob.text();
};
const waitForBlobHref = async (link: HTMLElement): Promise<void> => {
  await vi.waitFor(() => {
    expect(link.getAttribute('href')).toMatch(/^blob:/);
  });
};

describe('transpileLink', () => {
  beforeEach(() => {
    if (typeof URL.createObjectURL !== 'function') {
      URL.createObjectURL = () => '';
      URL.revokeObjectURL = () => {};
    }
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = `blob:mock/${blobsByUrl.size}`;
      blobsByUrl.set(url, blob as Blob);
      return url;
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    clearStylesheetCache();
    blobsByUrl.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('without styleIsolation', () => {
    it('aligns a sandboxed script preload with the pipeline fetch instead of leaving it unconsumable', () => {
      const link = document.createElement('link');
      link.rel = 'preload';
      link.as = 'script';
      link.setAttribute('href', '/scripts/entry.js');

      const result = transpileLink(
        link,
        baseURI,
        makeOpts({ compartment: {} as AssetsTranspilerOpts['compartment'] }),
      ) as HTMLLinkElement;

      expect(result).toBe(link);
      expect(result.as).toBe('fetch');
      expect(result.crossOrigin).toBe('anonymous');
      expect(result.getAttribute('href')).toBe('http://localhost:8000/scripts/entry.js');
    });

    it('keeps the include credentials of a use-credentials script preload', () => {
      const link = document.createElement('link');
      link.rel = 'preload';
      link.as = 'script';
      link.crossOrigin = 'use-credentials';
      link.setAttribute('href', '/scripts/entry.js');

      const result = transpileLink(
        link,
        baseURI,
        makeOpts({ compartment: {} as AssetsTranspilerOpts['compartment'] }),
      ) as HTMLLinkElement;

      expect(result.as).toBe('fetch');
      expect(result.crossOrigin).toBe('use-credentials');
    });

    it('returns the original link element with resolved href', () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/main.css');

      const result = transpileLink(link, baseURI, makeOpts());
      expect(result).toBe(link);
      expect(result.tagName).toBe('LINK');
      expect((result as HTMLLinkElement).href).toBe('http://localhost:8000/styles/main.css');
    });

    it('returns the original link element when href is absent', () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';

      const result = transpileLink(link, baseURI, makeOpts());
      expect(result).toBe(link);
    });

    it('routes modulepreload into compartment.preloadModule with credentials and AbortSignal without touching asset fetch', () => {
      const preloadModule = vi.fn();
      const assetFetch = vi.fn();
      const compartment = { preloadModule } as unknown as CompartmentModuleFacade;

      const link = document.createElement('link');
      link.rel = 'modulepreload';
      link.setAttribute('href', './chunks/vendor.js');

      const result = transpileLink(link, baseURI, makeOpts({ compartment, fetch: assetFetch })) as HTMLLinkElement;
      expect(result).toBe(link);
      expect(assetFetch).not.toHaveBeenCalled();
      expect(preloadModule).toHaveBeenCalledTimes(1);
      const [url, credentials, signal] = preloadModule.mock.calls[0] as [string, RequestCredentials, AbortSignal];
      expect(url).toBe('http://localhost:8000/chunks/vendor.js');
      expect(credentials).toBe('same-origin');
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);
      // Link is neutralized so the browser never fires a duplicate native request.
      expect(link.getAttribute('href')).toBeNull();
      expect(link.dataset.href).toBe('http://localhost:8000/chunks/vendor.js');
      expect(link.dataset.consumed).toBe('true');

      // Disposing compartment assets aborts the forwarded signal.
      disposeCompartmentAssets(compartment);
      expect(signal.aborted).toBe(true);
    });

    it('forwards include credentials for crossorigin=use-credentials modulepreload links', () => {
      const preloadModule = vi.fn();
      const compartment = { preloadModule } as unknown as CompartmentModuleFacade;

      const link = document.createElement('link');
      link.rel = 'modulepreload';
      link.crossOrigin = 'use-credentials';
      link.setAttribute('href', '/chunks/private.js');

      transpileLink(link, baseURI, makeOpts({ compartment }));
      expect(preloadModule).toHaveBeenCalledWith(
        'http://localhost:8000/chunks/private.js',
        'include',
        expect.any(AbortSignal),
      );
      disposeCompartmentAssets(compartment);
    });

    it('falls back to rel=preload as=fetch when a custom compartment facade omits preloadModule', () => {
      const link = document.createElement('link');
      link.rel = 'modulepreload';
      link.setAttribute('href', '/chunks/legacy.js');

      const result = transpileLink(
        link,
        baseURI,
        makeOpts({ compartment: {} as CompartmentModuleFacade }),
      ) as HTMLLinkElement;
      expect(result.rel).toBe('preload');
      expect(result.as).toBe('fetch');
      expect(result.crossOrigin).toBe('anonymous');
      expect(result.getAttribute('href')).toBe('http://localhost:8000/chunks/legacy.js');
    });

    it('preserves native modulepreload behavior when no compartment is present', () => {
      const link = document.createElement('link');
      link.rel = 'modulepreload';
      link.setAttribute('href', '/chunks/native.js');

      const result = transpileLink(link, baseURI, makeOpts()) as HTMLLinkElement;
      expect(result.rel).toBe('modulepreload');
      expect(result.getAttribute('href')).toBe('http://localhost:8000/chunks/native.js');
      expect(result.dataset.consumed).toBeUndefined();
    });
  });

  describe('with styleIsolation', () => {
    const styleIsolation = {
      appName: 'test-app',
      scopeRoot: '[data-name="test-app"]',
    };

    it('keeps the <link> element and moves its href aside while transpiling', () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/main.css');

      const mockFetch = vi.fn().mockResolvedValue(new Response('.btn { color: red; }'));
      const result = transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      // node identity is the whole point: app-attached handlers and native link semantics survive
      expect(result).toBe(link);
      expect(result.tagName).toBe('LINK');
      // the original href must never hit the network as an unscoped stylesheet
      expect(link.getAttribute('href')).toBeNull();
      expect(link.dataset.href).toBe('http://localhost:8000/styles/main.css');
    });

    it('fetches the CSS and lands an @scope-wrapped blob href', async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/main.css');

      const cssContent = '.container { margin: 0; }';
      const mockFetch = vi.fn().mockResolvedValue(new Response(cssContent));
      transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      await waitForBlobHref(link);

      expect(mockFetch).toHaveBeenCalledWith('http://localhost:8000/styles/main.css', {
        signal: expect.any(AbortSignal),
      });
      const css = await readBlobCss(link);
      expect(css).toContain('@scope ([data-name="test-app"])');
      expect(css).toContain('.container { margin: 0; }');
    });

    it('dispatches an error event and drops the stylesheet on fetch failure', async () => {
      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/broken.css');
      const onerror = vi.fn();
      link.addEventListener('error', onerror);

      const mockFetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      await vi.waitFor(() => {
        expect(onerror).toHaveBeenCalled();
      });

      // no href is ever set: the unscoped stylesheet must not leak globally
      expect(link.getAttribute('href')).toBeNull();
      expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('dropped to preserve isolation'));
      consoleSpy.mockRestore();
    });

    it('keeps native link attributes untouched (media/disabled/nonce/title)', () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/print.css');
      link.setAttribute('media', 'print');
      link.setAttribute('nonce', 'abc123');
      link.setAttribute('title', 'Alternative Theme');
      link.disabled = true;

      const mockFetch = vi.fn().mockResolvedValue(new Response('.print { color: black; }'));
      const result = transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      expect(result).toBe(link);
      expect(link.getAttribute('media')).toBe('print');
      expect(link.getAttribute('nonce')).toBe('abc123');
      expect(link.getAttribute('title')).toBe('Alternative Theme');
      expect(link.disabled).toBe(true);
    });

    it('reuses the same blob url for the same stylesheet and app', async () => {
      const link1 = document.createElement('link');
      link1.rel = 'stylesheet';
      link1.setAttribute('href', '/styles/main.css');
      const link2 = document.createElement('link');
      link2.rel = 'stylesheet';
      link2.setAttribute('href', '/styles/main.css');

      const mockFetch = vi.fn().mockResolvedValue(new Response('.shared { color: red; }'));
      transpileLink(link1, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));
      await waitForBlobHref(link1);

      transpileLink(link2, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));
      // cache hit applies synchronously
      expect(link2.getAttribute('href')).toBe(link1.getAttribute('href'));
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('passes baseURL so relative CSS assets get resolved', async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/main.css');

      const cssContent = `.bg { background: url("../images/hero.png"); }`;
      const mockFetch = vi.fn().mockResolvedValue(new Response(cssContent));
      transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      await waitForBlobHref(link);
      expect(await readBlobCss(link)).toContain('url("http://localhost:8000/images/hero.png")');
    });

    it('does not affect non-stylesheet links', () => {
      const link = document.createElement('link');
      link.rel = 'preload';
      link.setAttribute('href', '/scripts/main.js');
      link.as = 'script';

      const result = transpileLink(link, baseURI, makeOpts({ styleIsolation }));
      expect(result).toBe(link);
      expect(result.tagName).toBe('LINK');
    });

    it('rewrites a stylesheet preload to as=fetch so it matches the transpiler fetch', () => {
      const link = document.createElement('link');
      link.rel = 'preload';
      link.as = 'style';
      link.setAttribute('href', '/styles/main.css');

      const result = transpileLink(link, baseURI, makeOpts({ styleIsolation })) as HTMLLinkElement;
      expect(result).toBe(link);
      expect(result.as).toBe('fetch');
      expect(result.crossOrigin).toBe('anonymous');
    });

    it('does not affect links without href', () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';

      const result = transpileLink(link, baseURI, makeOpts({ styleIsolation }));
      expect(result).toBe(link);
    });

    it('handles CSS with @keyframes by prefixing animation names', async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/animations.css');

      const cssContent = `
@keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
.element { animation-name: fadeIn; }`;
      const mockFetch = vi.fn().mockResolvedValue(new Response(cssContent));
      transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      await waitForBlobHref(link);
      const css = await readBlobCss(link);
      expect(css).toContain('@keyframes __qk_test-app_fadeIn');
      expect(css).toContain('animation-name: __qk_test-app_fadeIn');
    });

    it('hoists @font-face outside @scope in fetched CSS', async () => {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', '/styles/fonts.css');

      const cssContent = `
@font-face { font-family: 'MyFont'; src: url('/fonts/myfont.woff2'); }
.text { font-family: 'MyFont'; }`;
      const mockFetch = vi.fn().mockResolvedValue(new Response(cssContent));
      transpileLink(link, baseURI, makeOpts({ styleIsolation, fetch: mockFetch }));

      await waitForBlobHref(link);
      const css = await readBlobCss(link);
      const fontFacePos = css.indexOf('@font-face');
      const scopePos = css.indexOf('@scope');
      expect(fontFacePos).toBeGreaterThanOrEqual(0);
      expect(scopePos).toBeGreaterThan(fontFacePos);
    });

    it('reuses cached raw CSS across different apps while scoping each app separately', async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response('.header { font-size: 16px; }'));

      const link1 = document.createElement('link');
      link1.rel = 'stylesheet';
      link1.setAttribute('href', 'https://example.com/common.css');
      transpileLink(
        link1,
        'https://example.com/',
        makeOpts({
          fetch: mockFetch,
          styleIsolation: { appName: 'app1', scopeRoot: '[data-name="app1"]' },
        }),
      );
      await waitForBlobHref(link1);

      const link2 = document.createElement('link');
      link2.rel = 'stylesheet';
      link2.setAttribute('href', 'https://example.com/common.css');
      transpileLink(
        link2,
        'https://example.com/',
        makeOpts({
          fetch: mockFetch,
          styleIsolation: { appName: 'app2', scopeRoot: '[data-name="app2"]' },
        }),
      );
      await waitForBlobHref(link2);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(await readBlobCss(link1)).toContain('[data-name="app1"]');
      expect(await readBlobCss(link2)).toContain('[data-name="app2"]');
      expect(link2.getAttribute('href')).not.toBe(link1.getAttribute('href'));
    });

    it('deduplicates concurrent in-flight fetches for the same stylesheet URL', async () => {
      let resolveFetch!: (response: Response) => void;
      const mockFetch = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );
      const opts = makeOpts({ fetch: mockFetch, styleIsolation });

      const links = Array.from({ length: 10 }, () => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.setAttribute('href', 'https://example.com/layout.css');
        transpileLink(link, 'https://example.com/', opts);
        return link;
      });

      expect(links.some((link) => /^blob:/.test(link.getAttribute('href') ?? ''))).toBe(false);

      resolveFetch(new Response('.container { width: 100%; }'));
      await vi.waitFor(() => {
        expect(links.every((link) => /^blob:/.test(link.getAttribute('href') ?? ''))).toBe(true);
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(new Set(links.map((link) => link.getAttribute('href'))).size).toBe(1);
    });
  });
});
