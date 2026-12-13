import { createSandbox, type SandboxController } from '@qiankunjs/sandbox';
import { transpileAssets as transpileAssetsFromCjsCopy } from '@qiankunjs/shared-cjs-copy';
import type { AppConfiguration, MicroApp } from 'qiankun';
import { LoadAppTimeoutError, QiankunError, loadMicroApp, precompileModuleSource, unloadMicroApp } from 'qiankun';
import { SUB_APP_ENTRIES } from '../../../ports';
import { createLocalStoragePrefixPlugin } from './localStoragePrefixPlugin';

// A global the sub apps read through the sandbox, to assert main-realm values stay visible inside it
(window as unknown as Record<string, unknown>).__MAIN_GLOBAL__ = 'value-from-main';

let styleSandbox: SandboxController | undefined;
const instances = new Map<string, MicroApp>();
const hookMetrics = new Map<string, { hookCalls: number; moduleFetches: number }>();
const entryStreamClosers = new Map<string, () => void>();

const precompiledEntryUrl = new URL('/entry.js', SUB_APP_ENTRIES['sub-esm']).href;
const precompiledDependencyUrl = new URL('/precompiled-dependency.js', precompiledEntryUrl).href;
const precompiledResolveHook = (specifier: string, referrer: string): string => new URL(specifier, referrer).href;
const precompiledEntrySource = `
import { message } from './precompiled-dependency.js';
export async function bootstrap() {}
export async function mount() {
  window.__PRECOMPILED_HOOK_POLLUTION__ = 'sandbox-only';
  const root = document.querySelector('#esm-root');
  if (!root) throw new Error('missing sandboxed esm root');
  root.innerHTML = '<p data-testid="precompiled-hook">' + message + ':source-path:' + String(window.__MAIN_GLOBAL__) + ':' + String(document.body.dataset.name) + '</p>';
}
export async function unmount() {
  const root = document.querySelector('#esm-root');
  if (root) root.innerHTML = '';
}
`;
const precompiledEntryArtifact = precompileModuleSource({
  source: precompiledEntrySource,
  url: precompiledEntryUrl,
  globalsBaseSet: ['document', 'window'],
  resolveHook: precompiledResolveHook,
});
// The test-only linked marker proves the engine consumes `code` directly. If
// it rewrites the retained original source in the hook path, the DOM says source-path.
precompiledEntryArtifact.code = precompiledEntryArtifact.code.replace('source-path', 'linked-path');
const precompiledDependencyArtifact = precompileModuleSource({
  source: `export const message = 'static dependency';`,
  url: precompiledDependencyUrl,
  globalsBaseSet: ['document', 'window'],
  resolveHook: precompiledResolveHook,
});
const precompiledArtifacts = new Map([
  [precompiledEntryUrl, Object.freeze(precompiledEntryArtifact)],
  [precompiledDependencyUrl, Object.freeze(precompiledDependencyArtifact)],
]);

function resolveContainer(containerKey: string): HTMLElement {
  let container = document.getElementById(`container-${containerKey}`);
  if (!container) {
    container = document.createElement('div');
    container.id = `container-${containerKey}`;
    document.getElementById('containers')!.appendChild(container);
  }
  return container;
}

// Imperative test API driven by playwright via page.evaluate
const testAPI = {
  async createStyleSandbox(assetBaseURI?: string): Promise<void> {
    const container = resolveContainer('style-sandbox');
    styleSandbox = createSandbox('style-sandbox', { container, styleIsolation: true, assetBaseURI });
    await styleSandbox.mount();
  },

  async disposeStyleSandbox(): Promise<void> {
    await styleSandbox?.dispose();
    styleSandbox = undefined;
  },

  /**
   * Load a sub app into a dedicated container. `key` allows multiple instances of the same app;
   * `containerKey` targets another key's container to drive cross-app shared-container scenarios.
   * Resolves with the single-spa status once mounted (or rejects with the load/mount error).
   */
  async load(
    name: keyof typeof SUB_APP_ENTRIES,
    configuration?: AppConfiguration,
    key: string = name,
    props?: Record<string, unknown>,
    containerKey: string = key,
  ): Promise<string> {
    const container = resolveContainer(containerKey);
    const app = loadMicroApp({ name, entry: SUB_APP_ENTRIES[name], container, props }, configuration);
    instances.set(key, app);
    await app.mountPromise;
    return app.getStatus();
  },

  /**
   * Like load, but returns right after kicking the app off — the caller observes the mount
   * through status()/settle(). This is the "caller forgot to await/unmount" shape the
   * container occupancy gate serializes.
   */
  loadDetached(
    name: keyof typeof SUB_APP_ENTRIES,
    key: string = name,
    containerKey: string = key,
    props?: Record<string, unknown>,
  ): string {
    const container = resolveContainer(containerKey);
    const app = loadMicroApp({ name, entry: SUB_APP_ENTRIES[name], container, props });
    instances.set(key, app);
    // surface failures through settle()/status() instead of an unhandled rejection
    void app.mountPromise.catch(() => undefined);
    return app.getStatus();
  },

  /** Await the app's mount settling either way; resolves with the status it settled in. */
  async settle(key: string): Promise<string> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    await app.mountPromise.catch(() => undefined);
    return app.getStatus();
  },

  async mountOutcome(key: string): Promise<{
    status: string;
    error?: string;
    frameworkError?: { code: string };
    timeoutError?: { appName: string; loadTimeout: number; elapsed: number };
  }> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    try {
      await app.mountPromise;
      return { status: app.getStatus() };
    } catch (error) {
      return {
        status: app.getStatus(),
        error: String(error),
        ...(error instanceof QiankunError ? { frameworkError: { code: error.code } } : {}),
        ...(error instanceof LoadAppTimeoutError
          ? { timeoutError: { appName: error.appName, loadTimeout: error.loadTimeout, elapsed: error.elapsed } }
          : {}),
      };
    }
  },

  async remount(key: string): Promise<string> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    await app.mount();
    return app.getStatus();
  },

  async unload(key: string): Promise<string> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    await app.unload();
    return app.getStatus();
  },

  async unloadNamed(name: string): Promise<void> {
    await unloadMicroApp(name);
  },

  /** Real HTTP body stays open until this load scope aborts the connection. */
  async loadWithNetworkEntryStream(
    key: string,
    containerKey: string,
    configuration?: AppConfiguration,
  ): Promise<string> {
    const entry = new URL(SUB_APP_ENTRIES['sub-classic']);
    entry.searchParams.set('open-entry-stream', key);
    const app = loadMicroApp(
      { name: 'sub-classic', entry: entry.href, container: resolveContainer(containerKey) },
      configuration,
    );
    instances.set(key, app);
    await app.mountPromise;
    return app.getStatus();
  },

  loadNetworkEntryDetached(key: string, containerKey: string, configuration?: AppConfiguration): void {
    void this.loadWithNetworkEntryStream(key, containerKey, configuration).catch(() => undefined);
  },

  async loadWithStoragePlugin(prefix: string, key: string, value: string): Promise<string> {
    return this.load(
      'sub-classic',
      {
        sandbox: {
          globals: { __E2E_STORAGE_PROBE__: value },
          plugins: [createLocalStoragePrefixPlugin(prefix)],
        },
      },
      key,
    );
  },

  /** Keep the entry's HTML tail pending after its lifecycle script has executed. */
  async loadWithOpenEntryStream(key: string, containerKey: string): Promise<string> {
    const nativeFetch = window.fetch.bind(window);
    return this.load(
      'sub-classic',
      {
        fetch: async (input, init) => {
          const response = await nativeFetch(input, init);
          if (String(input) !== SUB_APP_ENTRIES['sub-classic']) return response;

          const html = await response.text();
          const tailOffset = html.lastIndexOf('</body>');
          const encoder = new TextEncoder();
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode(html.slice(0, tailOffset)));
                entryStreamClosers.set(key, () => {
                  controller.enqueue(encoder.encode(html.slice(tailOffset)));
                  controller.close();
                });
              },
            }),
            { status: response.status, headers: response.headers },
          );
        },
      },
      key,
      undefined,
      containerKey,
    );
  },

  closeEntryStream(key: string): void {
    const close = entryStreamClosers.get(key);
    if (!close) throw new Error(`no open entry stream for key ${key}`);
    entryStreamClosers.delete(key);
    close();
  },

  async loadWithPrecompiledHook(key: string): Promise<string> {
    const metrics = { hookCalls: 0, moduleFetches: 0 };
    hookMetrics.set(key, metrics);

    const nativeFetch = window.fetch.bind(window);
    const configuration: AppConfiguration = {
      fetch: (input, init) => {
        if (precompiledArtifacts.has(String(input))) metrics.moduleFetches += 1;
        return nativeFetch(input, init);
      },
      sandbox: {
        resolveHook: precompiledResolveHook,
        importHook: (fullSpecifier) => {
          metrics.hookCalls += 1;
          const source = precompiledArtifacts.get(fullSpecifier);
          if (!source) return Promise.reject(new TypeError(`missing precompiled artifact ${fullSpecifier}`));
          return Promise.resolve({ source });
        },
      },
    };

    return this.load('sub-esm', configuration, key);
  },

  async loadWithDuplicateSharedCopy(name: keyof typeof SUB_APP_ENTRIES, key: string): Promise<string> {
    return this.load(
      name,
      {
        nodeTransformer: (node, opts) => transpileAssetsFromCjsCopy(node, SUB_APP_ENTRIES[name], opts),
      },
      key,
    );
  },

  hookMetrics(key: string): { hookCalls: number; moduleFetches: number } | undefined {
    return hookMetrics.get(key);
  },

  async unmount(key: string): Promise<string> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    await app.unmount();
    return app.getStatus();
  },

  async pause(key: string): Promise<number> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    const t0 = performance.now();
    await app.pause();
    return performance.now() - t0;
  },

  async resume(key: string): Promise<number> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    const t0 = performance.now();
    await app.resume();
    return performance.now() - t0;
  },

  /**
   * What a binding does when it swaps its container element: ask the old instance to unmount
   * without waiting, then load into the new element right away. Resolves with the new instance's
   * status once it mounted and the old unmount finished.
   */
  async swapContainer(name: keyof typeof SUB_APP_ENTRIES, key: string, nextKey: string): Promise<string> {
    const app = instances.get(key);
    if (!app) throw new Error(`no app instance for key ${key}`);
    const unmounting = app.unmount();
    const status = await this.load(name, undefined, nextKey);
    await unmounting;
    return status;
  },

  /**
   * Drop and recreate the container element (same id, same position), the way frameworks do
   * on a keyed re-render — e.g. the examples main app remounts a fresh container on retry.
   */
  resetContainer(key: string): void {
    const container = document.getElementById(`container-${key}`);
    if (container) {
      const fresh = document.createElement('div');
      fresh.id = container.id;
      container.replaceWith(fresh);
    }
    instances.delete(key);
  },

  status(key: string): string | undefined {
    return instances.get(key)?.getStatus();
  },

  /** Sandboxes still alive: each compartment keeps its global view on window until disposed. */
  liveCompartments(): number {
    return Object.keys(window).filter((key) => key.startsWith('__compartment_globalThis__')).length;
  },
};

declare global {
  interface Window {
    __E2E__: typeof testAPI;
  }
}

window.__E2E__ = testAPI;
