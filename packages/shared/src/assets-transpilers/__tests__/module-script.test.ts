// @vitest-environment jsdom
// happy-dom ignores `defaultView === null` on createHTMLDocument() and attempts to load scripts connected to it.
import { describe, expect, it, vi } from 'vitest';
import { type CompartmentModuleFacade, type DocumentModule } from '../../esm-sandbox';
import transpileLink from '../link';
import { isConsumedModuleScript } from '../module';
import transpileScript, { disposeCompartmentAssets } from '../script';

const baseUrl = 'https://app.host/';

const createCompartmentMock = () => ({
  dispose: vi.fn(),
  evaluateModuleScript: vi.fn<CompartmentModuleFacade['evaluateModuleScript']>().mockResolvedValue({}),
  import: vi.fn(),
  importDocumentModules: vi.fn(),
  load: vi.fn(),
  registerDocumentModule: vi.fn<CompartmentModuleFacade['registerDocumentModule']>(),
  registerImportMap: vi.fn(),
});

const classicScriptTransformer = (source: string) => source;

const transpile = (
  script: HTMLScriptElement,
  compartment: ReturnType<typeof createCompartmentMock>,
  extraOpts: { dynamicScript?: boolean } = {},
) =>
  transpileScript(script, baseUrl, {
    classicScriptTransformer,
    compartment: compartment as unknown as CompartmentModuleFacade,
    fetch: window.fetch,
    ...extraOpts,
  });

describe('module script routing', () => {
  it('neutralizes external module scripts in place while preserving resolved src and data-consumed', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', './main.js');
    script.setAttribute('entry', '');
    script.setAttribute('integrity', 'sha384-test');

    const transformed = transpile(script, compartment);

    expect(transformed).toBe(script);
    expect(transformed.ownerDocument).toBe(document);
    expect(transformed.parentNode).toBeNull();
    expect(transformed.getAttribute('src')).toBe('https://app.host/main.js');
    expect(transformed.getAttribute('integrity')).toBe('sha384-test');
    expect(transformed.dataset.consumed).toBe('true');
    expect(transformed.dataset.src).toBeUndefined();
    expect(transformed.dataset.esm).toBeUndefined();
    expect(isConsumedModuleScript(transformed)).toBe(true);
    expect(compartment.registerDocumentModule).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://app.host/main.js',
        baseUrl,
        isEntry: true,
        credentials: undefined,
        onLoad: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
  });

  it('ignores spoofed data-consumed on raw HTML and is idempotent on already-consumed elements', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', './main.js');
    script.dataset.consumed = 'true';

    transpile(script, compartment);
    transpile(script, compartment);

    expect(compartment.registerDocumentModule).toHaveBeenCalledTimes(1);
    expect(isConsumedModuleScript(script)).toBe(true);
  });

  it('dispatches load/error events from module hooks and suppresses them after disposal', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', './events.js');
    const onLoad = vi.fn();
    const onError = vi.fn();
    script.addEventListener('load', onLoad);
    script.addEventListener('error', onError);

    transpile(script, compartment);
    const registered = compartment.registerDocumentModule.mock.calls[0][0] as DocumentModule;

    registered.onLoad?.();
    registered.onError?.(new Error('boom'));
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    disposeCompartmentAssets(compartment);
    registered.onLoad?.();
    registered.onError?.(new Error('late'));
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('marks non-entry module scripts accordingly', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';
    script.setAttribute('src', '/src/other.js');

    transpile(script, compartment);

    expect(compartment.registerDocumentModule).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://app.host/src/other.js',
        baseUrl,
        isEntry: false,
        credentials: undefined,
      }),
    );
  });

  it('clears inline module code to empty text to stay strict-CSP safe', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';
    const code = `import '/@react-refresh';\nwindow.__preamble__ = true;`;
    script.textContent = code;

    const transformed = transpile(script, compartment);

    expect(compartment.registerDocumentModule).toHaveBeenCalledWith({ code, baseUrl, credentials: undefined });
    expect(transformed.textContent).toBe('');
    expect(transformed.dataset.consumed).toBe('true');
    expect(transformed.dataset.esm).toBeUndefined();
    expect(isConsumedModuleScript(transformed)).toBe(true);
  });

  it('routes dynamically appended external and inline module scripts to evaluateModuleScript', () => {
    const compartment = createCompartmentMock();
    const ext = document.createElement('script');
    ext.type = 'module';
    ext.setAttribute('src', './dynamic.js');

    transpile(ext, compartment, { dynamicScript: true });

    expect(compartment.registerDocumentModule).not.toHaveBeenCalled();
    expect(compartment.evaluateModuleScript).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://app.host/dynamic.js',
        baseUrl,
        credentials: undefined,
        onLoad: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
    expect(ext.getAttribute('src')).toBe('https://app.host/dynamic.js');
    expect(ext.dataset.consumed).toBe('true');

    const inline = document.createElement('script');
    inline.type = 'module';
    inline.textContent = 'export const dynamic = 1;';
    const onInlineError = vi.fn();
    inline.addEventListener('error', onInlineError);

    transpile(inline, compartment, { dynamicScript: true });

    expect(compartment.evaluateModuleScript).toHaveBeenLastCalledWith(
      expect.objectContaining({
        code: 'export const dynamic = 1;',
        baseUrl,
        credentials: undefined,
        onError: expect.any(Function),
      }),
    );
    const inlineCall = compartment.evaluateModuleScript.mock.calls.at(-1)?.[0];
    expect(inlineCall?.onLoad).toBeUndefined();
    inlineCall?.onError?.(new Error('missing dep'));
    expect(onInlineError).toHaveBeenCalledTimes(1);
    disposeCompartmentAssets(compartment);
    inlineCall?.onError?.(new Error('late'));
    expect(onInlineError).toHaveBeenCalledTimes(1);
    expect(inline.textContent).toBe('');
    expect(inline.dataset.consumed).toBe('true');
  });

  it.each([
    ['use-credentials', 'include'],
    ['anonymous', 'same-origin'],
  ] as const)('binds crossorigin=%s credentials to the registered document module', (crossOrigin, credentials) => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';
    script.crossOrigin = crossOrigin;
    script.src = './main.js';

    transpile(script, compartment);

    expect(compartment.registerDocumentModule).toHaveBeenCalledWith(expect.objectContaining({ credentials }));
  });

  it('leaves empty inline module hosts untouched on the first walk pass', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'module';

    transpile(script, compartment);

    expect(compartment.registerDocumentModule).not.toHaveBeenCalled();
    expect(isConsumedModuleScript(script)).toBe(false);
  });

  it('leaves native module scripts untouched when no compartment is present', () => {
    const script = document.createElement('script');
    script.type = 'module';
    script.textContent = 'console.log(1)';

    const transformed = transpileScript(script, baseUrl, { fetch: window.fetch });
    expect(transformed.dataset.consumed).toBeUndefined();
    expect(transformed.textContent).toBe('console.log(1)');
    expect(isConsumedModuleScript(transformed)).toBe(false);
  });
});

describe('importmap script interception', () => {
  it('parses the sub app import map and neutralizes the script type', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'importmap';
    const mapText = JSON.stringify({ imports: { vue: 'https://cdn.host/vue.js' } });
    script.textContent = mapText;

    const transformed = transpile(script, compartment);

    expect(compartment.registerImportMap).toHaveBeenCalledWith(mapText, baseUrl);
    expect(transformed.type).toBe('qiankun-importmap');
    expect(transformed.textContent).toContain('importmap consumed');
  });

  it('neutralizes the empty importmap host on the first walk pass without registering', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'importmap';

    const transformed = transpile(script, compartment);

    expect(compartment.registerImportMap).not.toHaveBeenCalled();
    expect(transformed.type).toBe('qiankun-importmap');
  });

  it('is idempotent across writable-dom re-visits (no double parse of the consumed comment)', () => {
    const compartment = createCompartmentMock();
    const script = document.createElement('script');
    script.type = 'importmap';
    script.textContent = JSON.stringify({ imports: { vue: 'https://cdn.host/vue.js' } });

    // first (registering) pass, then a re-visit where the element already carries the consumed comment
    transpile(script, compartment);
    transpile(script, compartment);

    // registered exactly once; the leftover comment is never re-parsed
    expect(compartment.registerImportMap).toHaveBeenCalledTimes(1);
  });
});

describe('modulepreload rewriting', () => {
  it('rewrites modulepreload links to as=fetch preloads when the compartment is active', () => {
    const compartment = createCompartmentMock();
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.setAttribute('href', '/src/main.js');

    const transformed = transpileLink(link, baseUrl, {
      compartment: compartment as unknown as CompartmentModuleFacade,
      fetch: window.fetch,
    }) as HTMLLinkElement;

    expect(transformed.rel).toBe('preload');
    expect(transformed.as).toBe('fetch');
    expect(transformed.getAttribute('href')).toBe('https://app.host/src/main.js');
    // matches the pipeline fetch() defaults (cors + same-origin)
    expect(transformed.crossOrigin).toBe('anonymous');
  });

  it('preserves use-credentials on rewritten modulepreload links', () => {
    const compartment = createCompartmentMock();
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.crossOrigin = 'use-credentials';
    link.setAttribute('href', './chunk.js');

    const transformed = transpileLink(link, baseUrl, {
      compartment: compartment as unknown as CompartmentModuleFacade,
      fetch: window.fetch,
    }) as HTMLLinkElement;

    expect(transformed.rel).toBe('preload');
    expect(transformed.as).toBe('fetch');
    expect(transformed.getAttribute('href')).toBe('https://app.host/chunk.js');
    expect(transformed.crossOrigin).toBe('use-credentials');
  });

  it('keeps modulepreload links untouched without a compartment', () => {
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.setAttribute('href', '/src/main.js');

    const transformed = transpileLink(link, baseUrl, { fetch: window.fetch });
    expect(transformed.getAttribute('href')).toBeTruthy();
  });
});
