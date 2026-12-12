import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// happy-dom cannot execute the native module/import-map capability probe.
vi.mock('../capability', () => ({ assertEsmSupport: vi.fn(async () => {}) }));

import { EsmSandboxEngine, type EsmSandboxEngineOpts } from '../engine';
import { assertEsmSupport } from '../capability';
import { QiankunError } from '../../reporter/QiankunError';
import { Deferred } from '../../utils';
import { resetImportMapRegistry } from '../import-map-registry';
import type { EsmInstance, InstanceHandle } from '../instance-registry';
import { moduleSourceInstanceKeyPlaceholder, precompileModuleSource } from '../precompile';
import type { ImportHook, ModuleDescriptor, ResolveHook } from '../types';

type MockWorld = {
  engine: EsmSandboxEngine;
  fetchMock: ReturnType<typeof vi.fn>;
  importerMock: ReturnType<typeof vi.fn>;
  codeByUrl: Map<string, string>;
  revoked: string[];
  getInstance: () => EsmInstance;
};

// reach an engine's instance through the same random-key/token bridge the runtime module blob uses,
// which is exactly how a real browser resolves it (accessor key and token are both unguessable)
const instanceOf = (handle: InstanceHandle): EsmInstance | undefined =>
  (globalThis as unknown as Record<string, ((token: string) => EsmInstance | undefined) | undefined>)[
    handle.accessorKey
  ]?.(handle.token);

/**
 * The mock importer simulates the browser module pipeline order: parse errors (duplicate lexical
 * declarations between the injected destructuring and module-own declarations) surface before
 * resolution errors, and probe specifiers never resolve.
 */
type EngineOverrides = Partial<
  Pick<
    EsmSandboxEngineOpts,
    'importHook' | 'loadHook' | 'materializeRedirect' | 'modules' | 'resolveHook' | 'subscribeGlobalSets'
  >
>;

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const createWorld = (
  modules: Partial<Record<string, string>>,
  opts: {
    appName?: string;
    engine?: EngineOverrides;
    wrapImporter?: (
      moduleUrl: string,
      next: (moduleUrl: string) => Promise<Record<string, unknown>>,
    ) => Promise<Record<string, unknown>>;
  } = {},
): MockWorld => {
  const codeByUrl = new Map<string, string>();
  const revoked: string[] = [];
  let seq = 0;

  const fetchMock = vi.fn((input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const source = modules[url];
    if (source === undefined) {
      return Promise.reject(new TypeError(`404 ${url}`));
    }
    return Promise.resolve(new Response(source, { status: 200 }));
  });

  const importerMock = vi.fn((moduleUrl: string): Promise<Record<string, unknown>> => {
    const code = codeByUrl.get(moduleUrl);
    if (code === undefined) {
      return Promise.reject(new TypeError(`Failed to fetch the module ${moduleUrl}`));
    }

    const destructureMatch = /const \{ ([^}]+) \} = __qk_view;/.exec(code);
    if (destructureMatch) {
      const names = destructureMatch[1].split(',').map((name) => name.trim());
      const body = code.replace(destructureMatch[0], '');
      for (const name of names) {
        if (new RegExp(`\\b(?:const|let|var|function|class)\\s+${name}\\b`).test(body)) {
          return Promise.reject(new SyntaxError(`Identifier '${name}' has already been declared`));
        }
      }
    }

    if (code.includes('/__probe__')) {
      return Promise.reject(new TypeError('Failed to resolve module specifier'));
    }

    return Promise.resolve({ moduleUrl, code });
  });

  const engine = new EsmSandboxEngine({
    appName: opts.appName ?? 'app-a',
    instanceId: 1,
    entryUrl: 'https://a.host/',
    fetch: fetchMock as unknown as typeof window.fetch,
    getGlobalsView: () => ({}),
    globalsBaseSet: ['window', 'document', 'console', 'history', 'location'],
    // the mock namespace only carries {code}; treat a module as lifecycle-bearing when its source
    // exports bootstrap/mount/unmount (named or via `export { ... }`)
    isLifecycleNamespace: (ns) => {
      const code = (ns as { code?: string }).code ?? '';
      return ['bootstrap', 'mount', 'unmount'].every((name) =>
        new RegExp(`\\b${name}\\b`).test(
          code
            .split('\n')
            .filter((line) => line.includes('export'))
            .join('\n'),
        ),
      );
    },
    ...opts.engine,
    moduleImporter: (moduleUrl) =>
      opts.wrapImporter ? opts.wrapImporter(moduleUrl, importerMock) : importerMock(moduleUrl),
    createModuleUrl: (code) => {
      const url = `mock:${++seq}`;
      codeByUrl.set(url, code);
      return url;
    },
    revokeModuleUrl: (url) => {
      revoked.push(url);
    },
  });

  return {
    engine,
    fetchMock,
    importerMock,
    codeByUrl,
    revoked,
    getInstance: () => instanceOf(engine.instanceHandle)!,
  };
};

const readInjectedImports = (): Record<string, string> =>
  Array.from(document.head.querySelectorAll('script[type="importmap"][data-qiankun="esm"]')).reduce(
    (acc, script) => ({ ...acc, ...(JSON.parse(script.textContent) as { imports: Record<string, string> }).imports }),
    {},
  );

beforeEach(() => {
  resetImportMapRegistry();
});

afterEach(() => {
  document.head.querySelectorAll('script[type="importmap"]').forEach((script) => script.remove());
});

describe('EsmSandboxEngine', () => {
  it.each([true, false])(
    'rejects an unsupported ESM document before loading modules (explicit entry: %s)',
    async (isEntry) => {
      const error = new QiankunError('Native dynamic import maps are unavailable', 'esm-unsupported');
      vi.mocked(assertEsmSupport).mockRejectedValueOnce(error).mockRejectedValueOnce(error);
      const world = createWorld({});
      world.engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry });
      await expect(world.engine.importDocumentModules()).rejects.toBe(error);
      expect(world.fetchMock).not.toHaveBeenCalled();
      expect(world.importerMock).not.toHaveBeenCalled();
      expect(readInjectedImports()).toEqual({});
      world.engine.dispose();
    },
  );

  it.each(['load', 'import'] as const)(
    'checks direct Compartment %s before fetching or evaluating a module',
    async (operation) => {
      const error = new QiankunError('Probe blocked', 'esm-capability-check-failed');
      vi.mocked(assertEsmSupport).mockRejectedValueOnce(error);
      const world = createWorld({});
      await expect(world.engine[operation]('./main.js')).rejects.toBe(error);
      expect(world.fetchMock).not.toHaveBeenCalled();
      expect(world.importerMock).not.toHaveBeenCalled();
      world.engine.dispose();
    },
  );

  it('does not probe documents without module scripts', async () => {
    vi.mocked(assertEsmSupport).mockClear();
    const world = createWorld({});
    await expect(world.engine.importDocumentModules()).resolves.toBeUndefined();
    expect(assertEsmSupport).not.toHaveBeenCalled();
    world.engine.dispose();
  });

  it('transpiles the module graph, injects the import map and resolves the entry namespace', async () => {
    const world = createWorld({
      'https://a.host/main.js': `import { inc } from './dep.js';\nconsole.log(window);\nexport function mount() { return inc(); }`,
      'https://a.host/dep.js': `export const inc = () => 1;`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });
    const entryPromise = engine.importDocumentModules();
    expect(engine.importDocumentModules()).toBe(entryPromise);
    const ns = (await entryPromise) as { code: string };

    // both modules fetched in parallel through the provided fetch
    expect(world.fetchMock).toHaveBeenCalledTimes(2);

    // the injected import map covers the runtime module and both graph modules
    const imports = readInjectedImports();
    expect(imports[`${engine.instanceKey}/__runtime__`]).toBeDefined();
    expect(imports[`${engine.instanceKey}/https://a.host/main.js`]).toBeDefined();
    expect(imports[`${engine.instanceKey}/https://a.host/dep.js`]).toBeDefined();

    // the entry module was rewritten against the synthetic specifier space
    expect(ns.code).toContain(`from '${engine.instanceKey}/https://a.host/dep.js'`);
  });

  it('executes every module script in document order and picks the lifecycle-bearing entry', async () => {
    const world = createWorld({
      'https://a.host/first.js': `export const first = true;`,
      'https://a.host/main.js': `export function bootstrap() {}\nexport function mount() {}\nexport function unmount() {}`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ url: 'https://a.host/first.js', baseUrl: 'https://a.host/' });
    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/' });

    const ns = (await engine.importDocumentModules()) as { code: string };
    expect(ns.code).toContain('sourceURL=https://a.host/main.js');
    const executedSourceUrls = world.importerMock.mock.calls.map(([moduleUrl]) => {
      const code = world.codeByUrl.get(String(moduleUrl)) ?? '';
      return /sourceURL=([^\n]+)/.exec(code)?.[1];
    });
    expect(executedSourceUrls).toEqual(['https://a.host/first.js', 'https://a.host/main.js']);
  });

  it('starts loading external document modules after the capability check, before sealing', async () => {
    const importHook: ImportHook = vi.fn(async () => ({ source: `export const mount = true;` }));
    const world = createWorld({}, { engine: { importHook } });

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      isEntry: true,
    });
    await vi.waitFor(() => expect(importHook).toHaveBeenCalledWith('https://a.host/main.js'));
    await expect(world.engine.importDocumentModules()).resolves.toBeDefined();
  });

  it('rejects document module registration after execution has been sealed', async () => {
    const world = createWorld({});

    await world.engine.importDocumentModules();

    expect(() => world.engine.registerDocumentModule({ code: 'export {};', baseUrl: 'https://a.host/' })).toThrowError(
      /registration .* is already sealed/,
    );
  });

  it('recovers from destructuring redeclaration collisions via probe and retry', async () => {
    const world = createWorld({
      'https://a.host/main.js': `const history = { push() {} };\nhistory.push();\nwindow.foo = 1;\nexport const mount = () => history;`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });

    const ns = (await engine.importDocumentModules()) as { code: string };
    // `history` was excluded after the redeclaration probe, `window` remains sandboxed
    expect(ns.code).toMatch(/const \{ window \} = __qk_view;/);
    expect(ns.code).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
  });

  describe('concurrent graph preparation', () => {
    const operations = ['load', 'import', 'dynamic import', 'document module'] as const;
    type Operation = (typeof operations)[number];

    const prepare = (world: MockWorld, operation: Operation, url: string): Promise<unknown> => {
      switch (operation) {
        case 'load':
          return world.engine.load(url);
        case 'import':
          return world.engine.import(url);
        case 'dynamic import':
          return world.getInstance().dynamicImport('same-origin', url, 'https://a.host/');
        case 'document module':
          world.engine.registerDocumentModule({ url, baseUrl: 'https://a.host/', isEntry: true });
          return world.engine.importDocumentModules();
      }
    };

    const pauseSharedProbe = (world: MockWorld) => {
      const started = new Deferred<void>();
      const gate = new Deferred<void>();
      const importModule = world.importerMock.getMockImplementation()!;
      world.importerMock.mockImplementation(async (url: string) => {
        const code = world.codeByUrl.get(url)!;
        if (code.includes('/__probe__') && code.includes('sourceURL=https://a.host/shared.js')) {
          started.resolve();
          await gate.promise;
        }
        return importModule(url);
      });
      return { started: started.promise, release: () => gate.resolve() };
    };

    it.each(operations)('waits for a shared dependency probe during concurrent %s', async (operation) => {
      const world = createWorld({
        'https://a.host/a.js': `import { value } from './shared.js'; export { value };`,
        'https://a.host/b.js': `import { value } from './shared.js'; const location = {}; window.value = value; export const result = [value, location];`,
        'https://a.host/shared.js': `const history = {}; window.auditHistory = history; export const value = 42;`,
      });
      const probe = pauseSharedProbe(world);
      const first = world.engine.import('./a.js');
      await probe.started;
      let settled = false;
      const second = prepare(world, operation, './b.js').then(() => {
        settled = true;
      });

      try {
        // B's own probe can complete, but its shared dependency is still being probed by A.
        await vi.waitFor(() => {
          expect(
            world.importerMock.mock.calls.some((args) => {
              const code = world.codeByUrl.get(String(args[0]))!;
              return code.includes('/__probe__') && code.includes('sourceURL=https://a.host/b.js');
            }),
          ).toBe(true);
        });
        expect(settled).toBe(false);
        expect(readInjectedImports()[`${world.engine.instanceKey}/https://a.host/shared.js`]).toBeUndefined();
        probe.release();
        await Promise.all([first, second]);
        const imports = readInjectedImports();
        const sharedUrl = imports[`${world.engine.instanceKey}/https://a.host/shared.js`];
        expect(sharedUrl).toBeDefined();
        expect(world.revoked).not.toContain(sharedUrl);
        expect(world.codeByUrl.get(sharedUrl)).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
      } finally {
        probe.release();
        await Promise.allSettled([first, second]);
        world.engine.dispose();
      }
    });

    it('waits for a shared dependency probe even when concurrent b.js skips its own probe', async () => {
      const world = createWorld({
        'https://a.host/a.js': `import { value } from './shared.js'; export { value };`,
        'https://a.host/b.js': `import { value } from './shared.js'; window.value = value; export const result = value;`,
        'https://a.host/shared.js': `const history = {}; window.auditHistory = history; export const value = 42;`,
      });
      const probe = pauseSharedProbe(world);
      const first = world.engine.import('./a.js');
      await probe.started;
      let settled = false;
      const second = world.engine.import('./b.js').then(() => {
        settled = true;
      });

      try {
        // Wait until b.js has been fetched and compiled (creating its immediate non-colliding moduleUrl).
        await vi.waitFor(() => {
          expect(
            Array.from(world.codeByUrl.values()).some((code) => code.includes('sourceURL=https://a.host/b.js')),
          ).toBe(true);
        });
        // Flush microtasks to prove b.js stays parked on shared.js's in-flight probe without probing itself.
        await Promise.resolve();
        await Promise.resolve();
        expect(
          world.importerMock.mock.calls.some((args) => {
            const code = world.codeByUrl.get(String(args[0]))!;
            return code.includes('/__probe__') && code.includes('sourceURL=https://a.host/b.js');
          }),
        ).toBe(false);
        expect(settled).toBe(false);
        expect(readInjectedImports()[`${world.engine.instanceKey}/https://a.host/shared.js`]).toBeUndefined();

        probe.release();
        await Promise.all([first, second]);
        const imports = readInjectedImports();
        const sharedUrl = imports[`${world.engine.instanceKey}/https://a.host/shared.js`];
        expect(sharedUrl).toBeDefined();
        expect(world.revoked).not.toContain(sharedUrl);
        expect(world.codeByUrl.get(sharedUrl)).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
      } finally {
        probe.release();
        await Promise.allSettled([first, second]);
        world.engine.dispose();
      }
    });

    it('does not publish typed dependency mappings from an unrelated pending graph', async () => {
      const world = createWorld({
        'https://a.host/a.js': `import data from './data.json' with { type: 'json' };\nimport { value } from './shared.js';\nexport { data, value };`,
        'https://a.host/shared.js': `const history = {}; window.auditHistory = history; export const value = 42;`,
        'https://a.host/b.js': `export const value = 7;`,
      });
      const probe = pauseSharedProbe(world);
      const pending = world.engine.import('./a.js');
      await probe.started;

      try {
        await world.engine.import('./b.js');
        expect(readInjectedImports()[`${world.engine.instanceKey}/https://a.host/data.json`]).toBeUndefined();
        probe.release();
        await pending;
        expect(readInjectedImports()[`${world.engine.instanceKey}/https://a.host/data.json`]).toBe(
          'https://a.host/data.json',
        );
      } finally {
        probe.release();
        await Promise.allSettled([pending]);
        world.engine.dispose();
      }
    });

    it('waits for the target probe before publishing a concurrent redirect alias', async () => {
      const world = createWorld(
        {
          'https://a.host/a.js': `import { value } from './shared.js'; export { value };`,
          'https://a.host/b.js': `import { value } from './alias.js'; const location = {}; window.value = value; export const result = [value, location];`,
          'https://a.host/shared.js': `const history = {}; window.auditHistory = history; export const value = 42;`,
        },
        {
          engine: {
            modules: {
              'https://a.host/alias.js': { specifier: './shared.js' },
            },
          },
        },
      );
      const probe = pauseSharedProbe(world);
      const first = world.engine.import('./a.js');
      await probe.started;
      let settled = false;
      const second = world.engine.import('./b.js').then(() => {
        settled = true;
      });

      try {
        await vi.waitFor(() => {
          expect(
            world.importerMock.mock.calls.some((args) => {
              const code = world.codeByUrl.get(String(args[0]))!;
              return code.includes('/__probe__') && code.includes('sourceURL=https://a.host/b.js');
            }),
          ).toBe(true);
        });
        expect(settled).toBe(false);
        const midImports = readInjectedImports();
        expect(midImports[`${world.engine.instanceKey}/https://a.host/alias.js`]).toBeUndefined();
        expect(midImports[`${world.engine.instanceKey}/https://a.host/shared.js`]).toBeUndefined();

        probe.release();
        await Promise.all([first, second]);
        const imports = readInjectedImports();
        const sharedUrl = imports[`${world.engine.instanceKey}/https://a.host/shared.js`];
        const aliasUrl = imports[`${world.engine.instanceKey}/https://a.host/alias.js`];
        expect(sharedUrl).toBeDefined();
        expect(aliasUrl).toBe(sharedUrl);
        expect(world.revoked).not.toContain(sharedUrl);
        expect(world.codeByUrl.get(sharedUrl)).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
      } finally {
        probe.release();
        await Promise.allSettled([first, second]);
        world.engine.dispose();
      }
    });
  });

  it('registers a shielded instance exposing view/resolve/dynamicImport', () => {
    const world = createWorld({});
    const instance = world.getInstance();

    expect(instance.view).toEqual({});
    expect(instance.resolve('./x.js', 'https://a.host/sub/')).toBe('https://a.host/sub/x.js');
  });

  it('resolves bare specifiers through the app own import map without injecting it into the document', async () => {
    const world = createWorld({
      'https://a.host/main.js': `import { createApp } from 'vue';\nexport const mount = createApp;`,
      'https://cdn.host/vue.js': `export const createApp = () => {};`,
    });
    const { engine } = world;

    engine.registerImportMap(JSON.stringify({ imports: { vue: 'https://cdn.host/vue.js' } }), 'https://a.host/');
    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });

    const ns = (await engine.importDocumentModules()) as { code: string };
    expect(world.fetchMock.mock.calls.map((call) => String(call[0]))).toContain('https://cdn.host/vue.js');
    expect(ns.code).toContain(`from '${engine.instanceKey}/https://cdn.host/vue.js'`);
    // the bare specifier itself never reaches the document import map
    expect(readInjectedImports()['vue']).toBeUndefined();
  });

  it('rejects the entry when a bare specifier cannot be resolved', async () => {
    const world = createWorld({
      'https://a.host/main.js': `import { x } from 'unresolvable-pkg';\nexport const mount = x;`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });

    const entryPromise = engine.importDocumentModules();
    await expect(entryPromise).rejects.toThrowError(/bare specifier 'unresolvable-pkg'/);
    await expect(entryPromise).rejects.toHaveProperty('code', 'module-unresolved');
  });

  it('runs the dynamic import pipeline with import map entries flushed beforehand', async () => {
    const world = createWorld({
      'https://a.host/main.js': `export const mount = 1;`,
      'https://a.host/lazy.js': `import './lazy-dep.js';\nexport const lazy = true;`,
      'https://a.host/lazy-dep.js': `export const dep = true;`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });
    await engine.importDocumentModules();

    const instance = world.getInstance();
    const ns = (await instance.dynamicImport('same-origin', './lazy.js', 'https://a.host/main.js')) as {
      code: string;
    };

    expect(ns.code).toContain('sourceURL=https://a.host/lazy.js');
    const imports = readInjectedImports();
    expect(imports[`${engine.instanceKey}/https://a.host/lazy.js`]).toBeDefined();
    expect(imports[`${engine.instanceKey}/https://a.host/lazy-dep.js`]).toBeDefined();
  });

  it('rejects synthetic specifiers in dynamic imports', async () => {
    const world = createWorld({});
    const instance = world.getInstance();

    await expect(
      instance.dynamicImport('same-origin', '__qk_other_1_1__/__runtime__', 'https://a.host/'),
    ).rejects.toThrowError(/synthetic specifier/);
  });

  it('executes inline module scripts through the pipeline', async () => {
    const world = createWorld({});
    const { engine } = world;

    engine.registerDocumentModule({
      code: `console.log(window);\nexport async function mount() {}`,
      baseUrl: 'https://a.host/',
    });
    const ns = (await engine.importDocumentModules()) as { code: string };
    expect(ns.code).toMatch(/const \{ (console, window|window, console) \} = __qk_view;/);
    expect(ns.code).toContain('sourceURL=https://a.host/');
  });

  it('substitutes /@vite/client with the HMR-disabled stub', async () => {
    const world = createWorld({
      'https://a.host/main.js': `import { createHotContext } from '/@vite/client';\nexport const mount = createHotContext;`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });

    await engine.importDocumentModules();
    // the vite client is never fetched from the network, its stub feeds the pipeline directly
    expect(world.fetchMock.mock.calls.map((call) => String(call[0]))).not.toContain('https://a.host/@vite/client');
    const imports = readInjectedImports();
    expect(imports[`${engine.instanceKey}/https://a.host/@vite/client`]).toBeDefined();
  });

  it('resolves the entry namespace with undefined when no module script exists', async () => {
    const world = createWorld({});
    await expect(world.engine.importDocumentModules()).resolves.toBeUndefined();
  });

  it('generates unique instance keys even for the same app instance', () => {
    const world1 = createWorld({});
    const world2 = createWorld({});
    expect(world1.engine.instanceKey).not.toBe(world2.engine.instanceKey);
  });

  it('keeps synthetic prefixes collision-safe across independently evaluated engine copies', async () => {
    let moduleUrlSequence = 0;
    const createEngine = (Engine: typeof EsmSandboxEngine) =>
      new Engine({
        appName: 'copy-safe',
        instanceId: 7,
        entryUrl: 'https://copy-safe.test/',
        fetch: vi.fn() as unknown as typeof window.fetch,
        getGlobalsView: () => ({}),
        globalsBaseSet: [],
        moduleImporter: async () => ({}),
        createModuleUrl: () => `mock:copy-safe-${String(++moduleUrlSequence)}`,
        revokeModuleUrl: () => {},
      });

    vi.resetModules();
    const firstCopy = await import('../engine');
    const first = createEngine(firstCopy.EsmSandboxEngine);
    vi.resetModules();
    const secondCopy = await import('../engine');
    const second = createEngine(secondCopy.EsmSandboxEngine);

    expect(first.instanceKey).toMatch(/^__qk_copy-safe_7_[0-9a-f]{16}_[0-9a-f]{16}__$/);
    expect(second.instanceKey).toMatch(/^__qk_copy-safe_7_[0-9a-f]{16}_[0-9a-f]{16}__$/);
    expect(first.instanceKey).not.toBe(second.instanceKey);

    first.dispose();
    second.dispose();
  });

  it('revokes module urls and unregisters the instance on dispose', async () => {
    const world = createWorld({
      'https://a.host/main.js': `export const mount = 1;`,
      'https://a.host/dep.js': `export const dep = 1;`,
    });
    const { engine } = world;

    engine.registerDocumentModule({ code: `import './dep.js';\nexport const mount = 1;`, baseUrl: 'https://a.host/' });
    await engine.importDocumentModules();

    const createdCount = world.codeByUrl.size;
    engine.dispose();
    const revokedCount = world.revoked.length;
    engine.dispose();
    await Promise.resolve();

    expect(instanceOf(engine.instanceHandle)).toBeUndefined();
    // every created blob (runtime + inline module + its dependency) is revoked, none leaked
    expect(world.revoked.length).toBeGreaterThanOrEqual(createdCount);
    expect(world.revoked).toHaveLength(revokedCount);
    expect(readInjectedImports()).toEqual({});
  });

  it('disposes one engine without removing another engine import maps or runtime bridge', async () => {
    const first = createWorld({ 'https://a.host/main.js': 'export const value = 1;' });
    const second = createWorld({ 'https://a.host/main.js': 'export const value = 2;' });
    await first.engine.import('./main.js');
    await second.engine.import('./main.js');
    const staleInstance = first.getInstance();
    const secondImports = Object.fromEntries(
      Object.entries(readInjectedImports()).filter(([specifier]) => specifier.startsWith(second.engine.instanceKey)),
    );

    first.engine.dispose();

    expect(readInjectedImports()).toEqual(secondImports);
    expect(instanceOf(second.engine.instanceHandle)).toBeDefined();
    expect(() => staleInstance.view).toThrow('has been disposed');
    // The disposed guard must not recurse through the options getter it protects.
    expect(() => staleInstance.view).toThrow(expect.objectContaining({ code: 'compartment-disposed' }));
    expect(() => staleInstance.resolve('./main.js')).toThrow('has been disposed');
    await expect(second.engine.import('./main.js')).resolves.toBeDefined();
    second.engine.dispose();
    expect(readInjectedImports()).toEqual({});
  });

  it('rejects an unresolved document entry immediately on disposal', async () => {
    const importHook: ImportHook = vi.fn(() => new Promise<ModuleDescriptor>(() => {}));
    const world = createWorld({}, { engine: { importHook } });
    world.engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });
    const entryPromise = world.engine.importDocumentModules();
    await vi.waitFor(() => expect(importHook).toHaveBeenCalledOnce());
    const rejection = expect(entryPromise).rejects.toThrow('has been disposed');

    world.engine.dispose();

    await rejection;
    expect(instanceOf(world.engine.instanceHandle)).toBeUndefined();
  });

  it('does not materialize or execute a document module whose import hook settles after dispose', async () => {
    let resolveDescriptor!: (descriptor: ModuleDescriptor) => void;
    const descriptorPromise = new Promise<ModuleDescriptor>((resolve) => {
      resolveDescriptor = resolve;
    });
    const importHook: ImportHook = vi.fn(() => descriptorPromise);
    const world = createWorld({}, { engine: { importHook } });

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      isEntry: true,
    });
    const entryPromise = world.engine.importDocumentModules();
    await vi.waitFor(() => expect(importHook).toHaveBeenCalledOnce());
    const createdBeforeDispose = world.codeByUrl.size;
    const rejection = expect(entryPromise).rejects.toThrowError('has been disposed');
    const descriptorValidation = vi.fn();
    const descriptor = new Proxy<ModuleDescriptor>(
      { source: `export const mount = true;` },
      {
        has(target, property) {
          descriptorValidation();
          return Reflect.has(target, property);
        },
      },
    );

    world.engine.dispose();
    resolveDescriptor(descriptor);

    await rejection;
    expect(descriptorValidation).not.toHaveBeenCalled();
    expect(world.importerMock).not.toHaveBeenCalled();
    expect(world.codeByUrl.size).toBe(createdBeforeDispose);
    expect(world.revoked).toHaveLength(createdBeforeDispose);
    expect(readInjectedImports()).toEqual({});
  });

  it('does not invoke a deferred custom import hook after immediate disposal', async () => {
    const importHook: ImportHook = vi.fn(async () => ({ source: `export const value = true;` }));
    const world = createWorld({}, { engine: { importHook } });

    const importPromise = world.engine.import('./main.js');
    world.engine.dispose();

    await expect(importPromise).rejects.toThrowError('has been disposed');
    expect(importHook).not.toHaveBeenCalled();
    expect(world.importerMock).not.toHaveBeenCalled();
  });

  it('does not rebuild a probe or create another module url when the probe rejects after dispose', async () => {
    let rejectProbe!: (reason: unknown) => void;
    const probePromise = new Promise<Record<string, unknown>>((_resolve, reject) => {
      rejectProbe = reject;
    });
    const world = createWorld({
      'https://a.host/main.js': `const history = {};\nwindow.history = history;\nexport { history };`,
    });
    world.importerMock.mockImplementation(() => probePromise);

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      isEntry: true,
    });
    const entryPromise = world.engine.importDocumentModules();
    await vi.waitFor(() => expect(world.importerMock).toHaveBeenCalledOnce());
    const createdBeforeDispose = world.codeByUrl.size;
    const rejection = expect(entryPromise).rejects.toThrowError('has been disposed');

    world.engine.dispose();
    const revokedAtDispose = world.revoked.length;
    rejectProbe(new SyntaxError("Identifier 'history' has already been declared"));

    await rejection;
    expect(world.codeByUrl.size).toBe(createdBeforeDispose);
    expect(world.revoked).toHaveLength(revokedAtDispose);
    expect(readInjectedImports()).toEqual({});
  });

  it('rejects a document entry when its module importer settles after dispose', async () => {
    let resolveImport!: (namespace: Record<string, unknown>) => void;
    const importPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveImport = resolve;
    });
    const world = createWorld({
      'https://a.host/main.js': `export const mount = true;`,
    });
    world.importerMock.mockImplementation(() => importPromise);

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      isEntry: true,
    });
    const entryPromise = world.engine.importDocumentModules();
    await vi.waitFor(() => expect(world.importerMock).toHaveBeenCalledOnce());
    const rejection = expect(entryPromise).rejects.toThrowError('has been disposed');

    world.engine.dispose();
    resolveImport({ mount: true });

    await rejection;
  });

  it.each(['public import', 'runtime dynamic import'] as const)(
    'rejects a %s when its module importer settles after dispose',
    async (operation) => {
      let resolveImport!: (namespace: Record<string, unknown>) => void;
      const importPromise = new Promise<Record<string, unknown>>((resolve) => {
        resolveImport = resolve;
      });
      const world = createWorld({
        'https://a.host/main.js': `export const value = true;`,
      });
      world.importerMock.mockImplementation(() => importPromise);
      const instance = world.getInstance();

      const pendingImport =
        operation === 'public import'
          ? world.engine.import('./main.js')
          : instance.dynamicImport('same-origin', './main.js', 'https://a.host/entry.js');
      await vi.waitFor(() => expect(world.importerMock).toHaveBeenCalledOnce());
      const rejection = expect(pendingImport).rejects.toThrowError('has been disposed');

      world.engine.dispose();
      resolveImport({ value: true });

      await rejection;
    },
  );

  it('uses a random accessor key and unguessable token (not the guessable instanceKey)', () => {
    const world = createWorld({});
    const { accessorKey, token } = world.engine.instanceHandle;
    // the accessor is not reachable under a fixed/guessable name, and the token is not the instanceKey
    expect(accessorKey).toMatch(/^__qk_i_[0-9a-f]+$/);
    expect(token).not.toBe(world.engine.instanceKey);
    expect((globalThis as Record<string, unknown>).__qk_instance).toBeUndefined();
  });

  it('picks the entry by lifecycle namespace when no entry attribute is marked', async () => {
    const world = createWorld({
      'https://a.host/main.js': `export function bootstrap() {}\nexport function mount() {}\nexport function unmount() {}`,
      'https://a.host/analytics.js': `export const track = () => {};`,
    });
    const { engine } = world;

    // the lifecycle module is registered FIRST, a non-lifecycle module LAST, neither marked entry
    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/' });
    engine.registerDocumentModule({ url: 'https://a.host/analytics.js', baseUrl: 'https://a.host/' });

    const ns = (await engine.importDocumentModules()) as { code: string };
    // main.js (with lifecycles) is chosen over the trailing analytics module
    expect(ns.code).toContain('sourceURL=https://a.host/main.js');
  });

  it('resolves to a non-lifecycle namespace so loadApp can fall back to latestSetProp', async () => {
    const world = createWorld({
      'https://a.host/analytics.js': `export const track = () => {};`,
    });
    const { engine } = world;

    // a classic app that only incidentally includes a non-lifecycle module script: the engine returns
    // the module namespace (no lifecycles), and loadApp's getLifecyclesFromExports then falls back to
    // latestSetProp/window[appName] — crucially, the module executing does NOT reject the whole app
    engine.registerDocumentModule({ url: 'https://a.host/analytics.js', baseUrl: 'https://a.host/' });

    const ns = (await engine.importDocumentModules()) as { code: string };
    expect(ns.code).toContain('sourceURL=https://a.host/analytics.js');
  });

  it('does not reject the entry when a non-entry module fails and no entry is marked', async () => {
    const world = createWorld({
      'https://a.host/broken.js': `import 'unresolvable-pkg';\nexport const x = 1;`,
      'https://a.host/main.js': `export function bootstrap() {}\nexport function mount() {}\nexport function unmount() {}`,
    });
    const { engine } = world;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    engine.registerDocumentModule({ url: 'https://a.host/broken.js', baseUrl: 'https://a.host/' });
    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/' });

    // the broken module is logged, not fatal; the lifecycle module still becomes the entry
    const ns = (await engine.importDocumentModules()) as { code: string };
    expect(ns.code).toContain('sourceURL=https://a.host/main.js');
  });

  it('passes typed static imports through to their original URL without fetching them as JS', async () => {
    const world = createWorld({
      'https://a.host/main.js': `import data from './data.json' with { type: 'json' };\nexport const mount = () => data;`,
    });
    const { engine } = world;
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });
    await engine.importDocumentModules();

    // the json module is never fetched/rewritten; its synthetic specifier maps straight to the original URL
    expect(world.fetchMock.mock.calls.map((call) => String(call[0]))).not.toContain('https://a.host/data.json');
    const imports = readInjectedImports();
    expect(imports[`${engine.instanceKey}/https://a.host/data.json`]).toBe('https://a.host/data.json');
  });

  it('binds credentials to concurrently registered document graphs without sticky engine state', async () => {
    const world = createWorld({
      'https://a.host/include.js': `import './shared.js';\nexport const include = true;`,
      'https://a.host/default.js': `import './shared.js';\nexport const defaultMode = true;`,
      'https://a.host/anonymous.js': `import './shared.js';\nexport const anonymous = true;`,
      'https://a.host/shared.js': `export const shared = true;`,
    });
    const { engine } = world;

    // Register all three before any graph has completed. `same-origin` and an
    // absent value share the default context; include has its own graph/cache.
    engine.registerDocumentModule({
      url: 'https://a.host/include.js',
      baseUrl: 'https://a.host/',
      credentials: 'include',
    });
    engine.registerDocumentModule({ url: 'https://a.host/default.js', baseUrl: 'https://a.host/' });
    engine.registerDocumentModule({
      url: 'https://a.host/anonymous.js',
      baseUrl: 'https://a.host/',
      credentials: 'same-origin',
    });
    await engine.importDocumentModules();

    expect(world.fetchMock).toHaveBeenCalledWith('https://a.host/include.js', { credentials: 'include' });
    expect(world.fetchMock).toHaveBeenCalledWith('https://a.host/default.js', undefined);
    expect(world.fetchMock).toHaveBeenCalledWith('https://a.host/anonymous.js', undefined);

    const sharedCalls = world.fetchMock.mock.calls.filter(([input]) => String(input) === 'https://a.host/shared.js');
    expect(sharedCalls).toHaveLength(2);
    expect(sharedCalls.map(([, init]) => init?.credentials)).toEqual(expect.arrayContaining([undefined, 'include']));

    const sharedMappings = Object.keys(readInjectedImports()).filter((specifier) =>
      specifier.endsWith('/https://a.host/shared.js'),
    );
    expect(sharedMappings).toHaveLength(2);
  });

  it('keeps public imports on default credentials after an include document graph', async () => {
    const world = createWorld({
      'https://a.host/main.js': `export const main = true;`,
    });

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      credentials: 'include',
    });
    await world.engine.importDocumentModules();
    await world.engine.import('./main.js');

    expect(world.fetchMock.mock.calls).toEqual([
      ['https://a.host/main.js', { credentials: 'include' }],
      ['https://a.host/main.js', undefined],
    ]);
  });

  it('keeps use-credentials on ordinary dynamic-import lazy graphs through the runtime bridge', async () => {
    const world = createWorld({
      'https://a.host/main.js': `export const load = () => import('./lazy.js');`,
      'https://a.host/lazy.js': `import './lazy-dep.js';\nexport const lazy = true;`,
      'https://a.host/lazy-dep.js': `export const dependency = true;`,
    });

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      credentials: 'include',
      isEntry: true,
    });
    await world.engine.importDocumentModules();

    const imports = readInjectedImports();
    const runtimeSpecifier = Object.keys(imports).find(
      (specifier) => specifier.includes('credentials_include__') && specifier.endsWith('/__runtime__'),
    );
    expect(runtimeSpecifier).toBeDefined();
    const runtimeSource = world.codeByUrl.get(imports[runtimeSpecifier!]);
    expect(runtimeSource).toContain('instance.dynamicImport("include", specifier, ...args)');

    await world.getInstance().dynamicImport('include', './lazy.js', 'https://a.host/main.js');

    expect(world.fetchMock).toHaveBeenCalledWith('https://a.host/lazy.js', { credentials: 'include' });
    expect(world.fetchMock).toHaveBeenCalledWith('https://a.host/lazy-dep.js', { credentials: 'include' });
    expect(world.fetchMock).not.toHaveBeenCalledWith('https://a.host/lazy.js', undefined);
  });

  it('calls resolveHook before importHook with canonical referrers and memoizes descriptors', async () => {
    const events: string[] = [];
    const sources: Record<string, string> = {
      'https://a.host/main.js': `import './dep.js';\nexport const main = true;`,
      'https://a.host/dep.js': `export const dep = true;`,
    };
    const resolveHook: ResolveHook = vi.fn((specifier, referrer) => {
      events.push(`resolve:${specifier}:${referrer}`);
      return new URL(specifier, referrer).href;
    });
    const importHook: ImportHook = vi.fn(async (fullSpecifier) => {
      events.push(`import:${fullSpecifier}`);
      return { source: sources[fullSpecifier] };
    });
    const world = createWorld({}, { engine: { resolveHook, importHook } });

    await world.engine.load('./main.js');

    expect(world.importerMock).not.toHaveBeenCalled();
    expect(events.slice(0, 4)).toEqual([
      'resolve:./main.js:https://a.host/',
      'import:https://a.host/main.js',
      'resolve:./dep.js:https://a.host/main.js',
      'import:https://a.host/dep.js',
    ]);

    await world.engine.import('./main.js');
    await world.engine.import('./main.js');
    expect(importHook).toHaveBeenCalledTimes(2);
  });

  it('memoizes rejected importHook promises', async () => {
    const failure = new TypeError('hook failed');
    const importHook: ImportHook = vi.fn(() => Promise.reject(failure));
    const world = createWorld({}, { engine: { importHook } });

    await expect(world.engine.load('./missing.js')).rejects.toBe(failure);
    await expect(world.engine.load('./missing.js')).rejects.toBe(failure);
    expect(importHook).toHaveBeenCalledTimes(1);
  });

  it('uses modules descriptors before importHook and follows redirect chains', async () => {
    const importHook: ImportHook = vi.fn(() => Promise.reject(new Error('must not be called')));
    const world = createWorld(
      {},
      {
        engine: {
          importHook,
          modules: {
            'virtual:alias': { specifier: 'virtual:middle' },
            'virtual:middle': { specifier: 'virtual:target' },
            'virtual:target': { source: `export const target = true;` },
          },
        },
      },
    );

    const namespace = (await world.engine.import('virtual:alias')) as { code: string };

    expect(importHook).not.toHaveBeenCalled();
    expect(namespace.code).toContain('sourceURL=virtual:target');
    const imports = readInjectedImports();
    expect(imports[`${world.engine.instanceKey}/virtual:alias`]).toBeDefined();
    expect(imports[`${world.engine.instanceKey}/virtual:middle`]).toBe(
      imports[`${world.engine.instanceKey}/virtual:alias`],
    );
  });

  it('rejects modules redirect cycles with the complete chain', async () => {
    const world = createWorld(
      {},
      {
        engine: {
          modules: {
            a: { specifier: 'b' },
            b: { specifier: 'a' },
          },
        },
      },
    );

    await expect(world.engine.load('a')).rejects.toThrowError(/module redirect cycle: a -> b -> a/);
  });

  it('keeps every redirect alias pointed at the blob rebuilt by collision probing', async () => {
    const world = createWorld(
      {},
      {
        engine: {
          modules: {
            'virtual:alias': { specifier: 'virtual:target' },
            'virtual:target': {
              source: `const history = {};
window.history = history;
export { history };`,
            },
          },
        },
      },
    );

    await world.engine.load('virtual:alias');

    const imports = readInjectedImports();
    const aliasUrl = imports[`${world.engine.instanceKey}/virtual:alias`];
    const targetUrl = imports[`${world.engine.instanceKey}/virtual:target`];
    expect(aliasUrl).toBe(targetUrl);
    expect(world.codeByUrl.get(targetUrl)).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
  });

  it('materializes host redirects as descriptors instead of changing resolveHook', async () => {
    const target = 'https://shared.host/main.js';
    const materializeRedirect = vi.fn((specifier: string) =>
      specifier === 'https://a.host/main.js' ? target : undefined,
    );
    const importHook: ImportHook = vi.fn(async (specifier) => {
      expect(specifier).toBe(target);
      return { source: `export const shared = true;` };
    });
    const world = createWorld({}, { engine: { importHook, materializeRedirect } });

    await world.engine.load('./main.js');

    expect(materializeRedirect).toHaveBeenCalledWith('https://a.host/main.js');
    expect(importHook).toHaveBeenCalledTimes(1);
    expect(importHook).toHaveBeenCalledWith(target);
  });

  it('uses loadHook as an importHook alias and rejects conflicting hooks', async () => {
    const loadHook: ImportHook = vi.fn(async () => ({ source: `export const loaded = true;` }));
    const world = createWorld({}, { engine: { loadHook } });

    await world.engine.load('./main.js');
    expect(loadHook).toHaveBeenCalledWith('https://a.host/main.js');

    const importHook: ImportHook = async () => ({ source: '' });
    expect(() => createWorld({}, { engine: { importHook, loadHook } })).toThrowError(
      /importHook and loadHook must reference the same hook/,
    );
  });

  it.each([
    [
      'multiple descriptor fields',
      { source: '', specifier: './target.js' },
      /must contain exactly one of source, namespace or specifier/,
    ],
    ['a malformed ModuleSource', { source: { code: '' } }, /must be a string or ModuleSource/],
    ['an empty redirect', { specifier: '' }, /must be a non-empty specifier/],
    ['a primitive namespace', { namespace: 1 }, /must be a module namespace object/],
  ])('rejects %s returned by importHook', async (_label, descriptor, expected) => {
    const importHook: ImportHook = async () => descriptor as unknown as ModuleDescriptor;
    const world = createWorld({}, { engine: { importHook } });

    const loadPromise = world.engine.load('./main.js');
    await expect(loadPromise).rejects.toThrowError(expected);
    await expect(loadPromise).rejects.toHaveProperty('code', 'module-descriptor-invalid');
  });

  it('materializes one portable precompiled graph in multiple instances without mutating the descriptors', async () => {
    const entryUrl = 'https://a.host/precompiled.js';
    const depUrl = 'https://a.host/dep.js';
    const resolveHook: ResolveHook = (specifier, referrer) => new URL(specifier, referrer).href;
    const entrySource = `import { value } from './dep.js';\ndocument.title;\nexport const result = value + '-source-path';`;
    const entryArtifact = precompileModuleSource({
      source: entrySource,
      url: entryUrl,
      globalsBaseSet: ['document'],
      resolveHook,
    });
    // Test-only marker: consuming the linked `code` must preserve this change. A
    // rewrite from `source` inside the engine would restore "source-path".
    entryArtifact.code = entryArtifact.code.replace('source-path', 'linked-path');
    const depArtifact = precompileModuleSource({
      source: `export const value = 'dep';`,
      url: depUrl,
      globalsBaseSet: ['document'],
      resolveHook,
    });
    Object.freeze(entryArtifact.deps);
    Object.freeze(entryArtifact.typedDeps);
    Object.freeze(entryArtifact.destructured);
    Object.freeze(entryArtifact);
    Object.freeze(depArtifact);

    const artifacts = new Map([
      [entryUrl, entryArtifact],
      [depUrl, depArtifact],
    ]);
    const createHook = (): ImportHook =>
      vi.fn(async (specifier) => {
        const source = artifacts.get(specifier);
        if (!source) throw new TypeError(`missing artifact ${specifier}`);
        return { source };
      });
    const firstHook = createHook();
    const secondHook = createHook();
    const first = createWorld({}, { appName: 'first', engine: { importHook: firstHook } });
    const second = createWorld({}, { appName: 'second', engine: { importHook: secondHook } });

    const firstNamespace = (await first.engine.import('./precompiled.js')) as { code: string };
    const secondNamespace = (await second.engine.import('./precompiled.js')) as { code: string };

    expect(first.fetchMock).not.toHaveBeenCalled();
    expect(second.fetchMock).not.toHaveBeenCalled();
    expect(firstHook).toHaveBeenCalledTimes(2);
    expect(secondHook).toHaveBeenCalledTimes(2);
    expect(firstNamespace.code).toContain('linked-path');
    expect(secondNamespace.code).toContain('linked-path');
    expect(firstNamespace.code).toContain(first.engine.instanceKey);
    expect(secondNamespace.code).toContain(second.engine.instanceKey);
    expect(firstNamespace.code).not.toContain(moduleSourceInstanceKeyPlaceholder);
    expect(secondNamespace.code).not.toContain(moduleSourceInstanceKeyPlaceholder);
    expect(entryArtifact.instanceKey).toBe(moduleSourceInstanceKeyPlaceholder);
    expect(entryArtifact.code).toContain(moduleSourceInstanceKeyPlaceholder);
  });

  it('relocates only structured synthetic prefixes in portable ModuleSource code', async () => {
    const placeholder = moduleSourceInstanceKeyPlaceholder;
    const entryUrl = `https://a.host/apps/${placeholder}/entry.js`;
    const depUrl = `https://cdn.host/deps/${placeholder}/dep.js`;
    const userString = `${placeholder}/user-string`;
    const userComment = `${placeholder}/user-comment`;
    const resolveHook: ResolveHook = (specifier, referrer) =>
      specifier === 'collision-dep' ? depUrl : new URL(specifier, referrer).href;
    const entryArtifact = precompileModuleSource({
      source: [
        `import { value } from 'collision-dep';`,
        `const marker = ${JSON.stringify(userString)};`,
        `// ${userComment}`,
        `export const metaUrl = import.meta.url;`,
        `export const result = marker + value;`,
      ].join('\n'),
      url: entryUrl,
      globalsBaseSet: [],
      resolveHook,
    });
    const depArtifact = precompileModuleSource({
      source: `export const value = '-dep';`,
      url: depUrl,
      globalsBaseSet: [],
      resolveHook,
    });
    const originalLinkedCode = entryArtifact.code;
    const artifacts = new Map([
      [entryUrl, entryArtifact],
      [depUrl, depArtifact],
    ]);
    const importHook: ImportHook = vi.fn(async (specifier) => {
      const source = artifacts.get(specifier);
      if (!source) throw new TypeError(`missing artifact ${specifier}`);
      return { source };
    });
    const world = createWorld({}, { engine: { importHook } });

    const namespace = (await world.engine.import(entryUrl)) as { code: string };

    expect(namespace.code).toContain(`${world.engine.instanceKey}/${depUrl}`);
    expect(namespace.code).not.toContain(`${placeholder}/${depUrl}`);
    expect(namespace.code).toContain(JSON.stringify(userString));
    expect(namespace.code).toContain(`// ${userComment}`);
    expect(namespace.code).toContain(`const __qk_import_meta = { url: ${JSON.stringify(entryUrl)}`);
    expect(namespace.code).toContain(`//# sourceURL=${entryUrl}`);
    expect(entryArtifact.code).toBe(originalLinkedCode);
    expect(entryArtifact.deps).toEqual([depUrl]);
    expect(importHook).toHaveBeenCalledTimes(2);
    expect(world.fetchMock).not.toHaveBeenCalled();
  });

  it('rebuilds a precompiled ModuleSource collision without recalling importHook', async () => {
    const originalSource = `const history = {};
window.history = history;
export { history };`;
    const source = precompileModuleSource({
      source: originalSource,
      url: 'https://a.host/precompiled.js',
      globalsBaseSet: ['history', 'window'],
      resolveHook: (specifier, referrer) => new URL(specifier, referrer).href,
    });
    const importHook: ImportHook = vi.fn(async () => ({
      source,
    }));
    const world = createWorld({}, { engine: { importHook } });

    const namespace = (await world.engine.import('./precompiled.js')) as { code: string };

    expect(importHook).toHaveBeenCalledTimes(1);
    expect(namespace.code).toMatch(/const \{ window \} = __qk_view;/);
    expect(namespace.code).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
  });

  it('returns namespace descriptors by identity and builds a bridge for static imports', async () => {
    const sharedValue = { stable: true };
    const sharedNamespace = { default: sharedValue, sharedValue };
    const world = createWorld(
      {},
      {
        engine: {
          importHook: async (specifier) => {
            expect(specifier).toBe('https://a.host/main.js');
            return { source: `import value, { sharedValue } from 'virtual:shared';\nexport { value, sharedValue };` };
          },
          modules: {
            'virtual:shared': { namespace: sharedNamespace },
          },
        },
      },
    );

    expect(await world.engine.import('virtual:shared')).toBe(sharedNamespace);
    await world.engine.load('./main.js');

    const imports = readInjectedImports();
    const bridgeUrl = imports[`${world.engine.instanceKey}/virtual:shared`];
    expect(bridgeUrl).toBeDefined();
    const bridgeCode = world.codeByUrl.get(bridgeUrl);
    expect(bridgeCode).toContain('__qk_get_namespace');
    expect(bridgeCode).toContain('export default __qk_namespace.default');
    expect(bridgeCode).toContain('export const sharedValue');
  });

  it('rebuilds probe collisions without recalling importHook', async () => {
    const importHook: ImportHook = vi.fn(async () => ({
      source: `const history = { push() {} };\nhistory.push();\nwindow.foo = 1;\nexport const mount = () => history;`,
    }));
    const world = createWorld({}, { engine: { importHook } });

    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      isEntry: true,
    });
    const namespace = (await world.engine.importDocumentModules()) as { code: string };

    expect(importHook).toHaveBeenCalledTimes(1);
    expect(namespace.code).toMatch(/const \{ window \} = __qk_view;/);
    expect(namespace.code).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
  });

  it('awaits an in-flight probe when a concurrent graph shares the same colliding module', async () => {
    const probeStarted = createDeferred();
    const probeGate = createDeferred();
    const branchBReachedProbe = createDeferred();
    let sharedProbeAttempts = 0;

    const world = createWorld(
      {
        'https://a.host/branch-a.js': `import { shared } from './shared.js';\nexport { shared };`,
        'https://a.host/branch-b.js': `import { shared } from './shared.js';\nconst location = window.location;\nconst branchBMarker = location;\nexport { shared, branchBMarker };`,
        'https://a.host/shared.js': `const history = { kind: 'shared' };\nwindow.foo = 1;\nexport const shared = history.kind;`,
      },
      {
        wrapImporter: async (moduleUrl, next) => {
          const code = world.codeByUrl.get(moduleUrl) ?? '';
          if (code.includes('/__probe__')) {
            if (code.includes("kind: 'shared'") && sharedProbeAttempts === 0) {
              sharedProbeAttempts += 1;
              probeStarted.resolve();
              await probeGate.promise;
            } else if (code.includes("kind: 'shared'")) {
              sharedProbeAttempts += 1;
            } else if (code.includes('branchBMarker')) {
              try {
                return await next(moduleUrl);
              } finally {
                branchBReachedProbe.resolve();
              }
            }
          }
          return next(moduleUrl);
        },
      },
    );

    const sharedKey = `${world.engine.instanceKey}/https://a.host/shared.js`;
    const loadA = world.engine.load('./branch-a.js');
    let loadB: Promise<unknown> | undefined;

    try {
      await probeStarted.promise;

      let loadBSettledBeforeProbe = false;
      loadB = world.engine.load('./branch-b.js').then(() => {
        loadBSettledBeforeProbe = true;
      });
      await branchBReachedProbe.promise;
      expect(sharedProbeAttempts).toBe(1);
      expect(loadBSettledBeforeProbe).toBe(false);
      expect(readInjectedImports()[sharedKey]).toBeUndefined();

      probeGate.resolve();
      await Promise.all([loadA, loadB]);

      const sharedUrl = readInjectedImports()[sharedKey];
      expect(sharedUrl).toBeDefined();
      expect(world.codeByUrl.get(sharedUrl!)).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
    } finally {
      probeGate.resolve();
      await Promise.allSettled([loadA, loadB].filter(Boolean));
      world.engine.dispose();
    }
  });

  it('does not flush another concurrent graph’s un-probed colliding entry when a sibling finishes first', async () => {
    const slowProbeStarted = createDeferred();
    const slowProbeGate = createDeferred();

    const world = createWorld(
      {
        'https://a.host/slow.js': `const history = { kind: 'slow' };\nwindow.foo = 1;\nexport const slow = history.kind;`,
        'https://a.host/fast.js': `export const fast = 'ok';`,
      },
      {
        wrapImporter: async (moduleUrl, next) => {
          const code = world.codeByUrl.get(moduleUrl) ?? '';
          if (code.includes('/__probe__')) {
            slowProbeStarted.resolve();
            await slowProbeGate.promise;
          }
          return next(moduleUrl);
        },
      },
    );

    const slowKey = `${world.engine.instanceKey}/https://a.host/slow.js`;
    const slowPromise = world.engine.import('./slow.js');

    try {
      await slowProbeStarted.promise;

      await expect(world.engine.import('./fast.js')).resolves.toBeDefined();
      expect(readInjectedImports()[slowKey]).toBeUndefined();

      slowProbeGate.resolve();
      const slowNamespace = (await slowPromise) as { code: string };
      expect(slowNamespace.code).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);

      const slowUrl = readInjectedImports()[slowKey];
      expect(slowUrl).toBeDefined();
      expect(world.codeByUrl.get(slowUrl!)).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
    } finally {
      slowProbeGate.resolve();
      await Promise.allSettled([slowPromise]);
      world.engine.dispose();
    }
  });

  it.each([
    "Identifier 'history' has already been declared",
    "redeclaration of const 'history'",
    "Cannot declare a lexical variable twice: 'history'.",
    "Cannot declare a const variable twice: 'history'.",
    "Cannot declare a let variable twice: 'history'.",
    "Cannot declare a class twice: 'history'.",
    "Cannot declare a var variable that shadows a let/const/class variable: 'history'.",
    "Cannot declare a function that shadows a let/const/class/function variable 'history'.",
  ])('extracts collided identifier from engine SyntaxError format: %s', async (errorMessage) => {
    const world = createWorld(
      {
        'https://a.host/main.js': `const history = { push() {} };\nwindow.foo = 1;\nexport const mount = () => history;`,
      },
      {
        wrapImporter: async (moduleUrl, next) => {
          const code = world.codeByUrl.get(moduleUrl) ?? '';
          if (code.includes('/__probe__') && /const \{ [^}]*history[^}]*\} = __qk_view;/.test(code)) {
            throw new SyntaxError(errorMessage);
          }
          return next(moduleUrl);
        },
      },
    );
    world.engine.registerDocumentModule({ url: 'https://a.host/main.js', baseUrl: 'https://a.host/', isEntry: true });

    const ns = (await world.engine.importDocumentModules()) as { code: string };
    expect(ns.code).toMatch(/const \{ window \} = __qk_view;/);
    expect(ns.code).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
    world.engine.dispose();
  });

  it('invokes document module onLoad/onError hooks according to HTML module semantics', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const world = createWorld(
        {
          'https://a.host/ok.js': `export const ok = true;`,
          'https://a.host/runtime-throw.js': `export const bad = 1;`,
          'https://a.host/syntax-err.js': `export const bad = 2;`,
        },
        {
          wrapImporter: async (moduleUrl, next) => {
            const code = world.codeByUrl.get(moduleUrl) ?? '';
            if (code.includes('https://a.host/runtime-throw.js') && !code.includes('/__probe__')) {
              throw new Error('runtime throw');
            }
            if (code.includes('https://a.host/syntax-err.js') && !code.includes('/__probe__')) {
              throw new SyntaxError('parse failure');
            }
            return next(moduleUrl);
          },
        },
      );

      const okLoad = vi.fn();
      const okError = vi.fn();
      const missingLoad = vi.fn();
      const missingError = vi.fn();
      const runtimeLoad = vi.fn();
      const runtimeError = vi.fn();
      const syntaxLoad = vi.fn();
      const syntaxError = vi.fn();

      world.engine.registerDocumentModule({
        url: 'https://a.host/ok.js',
        baseUrl: 'https://a.host/',
        isEntry: true,
        onLoad: okLoad,
        onError: okError,
      });
      world.engine.registerDocumentModule({
        url: 'https://a.host/missing.js',
        baseUrl: 'https://a.host/',
        onLoad: missingLoad,
        onError: missingError,
      });
      world.engine.registerDocumentModule({
        url: 'https://a.host/runtime-throw.js',
        baseUrl: 'https://a.host/',
        onLoad: runtimeLoad,
        onError: runtimeError,
      });
      world.engine.registerDocumentModule({
        url: 'https://a.host/syntax-err.js',
        baseUrl: 'https://a.host/',
        onLoad: syntaxLoad,
        onError: syntaxError,
      });

      await world.engine.importDocumentModules();
      await vi.waitFor(() => expect(syntaxError).toHaveBeenCalledTimes(1));

      expect(okLoad).toHaveBeenCalledTimes(1);
      expect(okError).not.toHaveBeenCalled();
      expect(missingLoad).not.toHaveBeenCalled();
      expect(missingError).toHaveBeenCalledTimes(1);
      expect(runtimeLoad).toHaveBeenCalledTimes(1);
      expect(runtimeError).not.toHaveBeenCalled();
      expect(syntaxLoad).not.toHaveBeenCalled();
      world.engine.dispose();
    } finally {
      consoleError.mockRestore();
    }
  });

  it('notifies all queued document modules via onError when ESM capability check rejects', async () => {
    vi.mocked(assertEsmSupport).mockRejectedValueOnce(new QiankunError('unsupported', 'esm-unsupported'));
    const world = createWorld({ 'https://a.host/main.js': `export const mount = 1;` });
    const onLoad = vi.fn();
    const onError = vi.fn();
    world.engine.registerDocumentModule({
      url: 'https://a.host/main.js',
      baseUrl: 'https://a.host/',
      isEntry: true,
      onLoad,
      onError,
    });

    await expect(world.engine.importDocumentModules()).rejects.toMatchObject({ code: 'esm-unsupported' });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onLoad).not.toHaveBeenCalled();
    world.engine.dispose();
  });

  it('evaluates dynamically appended external and inline modules via evaluateModuleScript after sealing', async () => {
    const world = createWorld({
      'https://a.host/entry.js': `export const mount = 1;`,
      'https://a.host/dynamic.js': `window.__DYNAMIC__ = true;\nexport const dynamic = 42;`,
    });

    world.engine.registerDocumentModule({ url: 'https://a.host/entry.js', baseUrl: 'https://a.host/', isEntry: true });
    await world.engine.importDocumentModules();

    // Document registration is sealed, but evaluateModuleScript handles runtime-appended module scripts.
    expect(() =>
      world.engine.registerDocumentModule({ url: 'https://a.host/dynamic.js', baseUrl: 'https://a.host/' }),
    ).toThrowError(expect.objectContaining({ code: 'module-registration-sealed' }));

    const onLoad = vi.fn();
    const onError = vi.fn();
    const extNs = (await world.engine.evaluateModuleScript({
      url: 'https://a.host/dynamic.js',
      baseUrl: 'https://a.host/',
      onLoad,
      onError,
    })) as { code: string };
    expect(extNs.code).toContain('window.__DYNAMIC__ = true;');
    expect(onLoad).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    const inlineNs = (await world.engine.evaluateModuleScript({
      code: `export const fromInline = true;`,
      baseUrl: 'https://a.host/',
    })) as { code: string };
    expect(inlineNs.code).toContain('export const fromInline = true;');

    const failLoad = vi.fn();
    const failError = vi.fn();
    await expect(
      world.engine.evaluateModuleScript({
        url: 'https://a.host/404.js',
        baseUrl: 'https://a.host/',
        onLoad: failLoad,
        onError: failError,
      }),
    ).rejects.toThrow();
    expect(failLoad).not.toHaveBeenCalled();
    expect(failError).toHaveBeenCalledTimes(1);

    // Disposal suppresses late hooks on in-flight evaluateModuleScript calls.
    const pendingFetch = createDeferred<Response>();
    world.fetchMock.mockImplementationOnce(() => pendingFetch.promise);
    const disposedLoad = vi.fn();
    const disposedError = vi.fn();
    const inFlight = world.engine.evaluateModuleScript({
      url: 'https://a.host/late.js',
      baseUrl: 'https://a.host/',
      onLoad: disposedLoad,
      onError: disposedError,
    });
    world.engine.dispose();
    pendingFetch.resolve(new Response('export const late = 1;'));
    await expect(inFlight).rejects.toThrow();
    expect(disposedLoad).not.toHaveBeenCalled();
    expect(disposedError).not.toHaveBeenCalled();
  });

  it('isolates throwing onLoad/onError hooks without double-firing or aborting subsequent document modules', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const world = createWorld({
        'https://a.host/entry.js': `export const mount = 1;`,
        'https://a.host/second.js': `export const second = 2;`,
        'https://a.host/third.js': `export const third = 3;`,
      });

      const entryLoad = vi.fn(() => {
        throw new Error('entry onLoad threw');
      });
      const entryError = vi.fn();
      const secondLoad = vi.fn(() => {
        throw new SyntaxError('second onLoad threw syntax');
      });
      const secondError = vi.fn();
      const thirdLoad = vi.fn();

      world.engine.registerDocumentModule({
        url: 'https://a.host/entry.js',
        baseUrl: 'https://a.host/',
        isEntry: true,
        onLoad: entryLoad,
        onError: entryError,
      });
      world.engine.registerDocumentModule({
        url: 'https://a.host/second.js',
        baseUrl: 'https://a.host/',
        onLoad: secondLoad,
        onError: secondError,
      });
      world.engine.registerDocumentModule({
        url: 'https://a.host/third.js',
        baseUrl: 'https://a.host/',
        onLoad: thirdLoad,
      });

      const entryNs = (await world.engine.importDocumentModules()) as { code: string };
      expect(entryNs.code).toContain('export const mount = 1;');
      await vi.waitFor(() => expect(thirdLoad).toHaveBeenCalledTimes(1));

      expect(entryLoad).toHaveBeenCalledTimes(1);
      expect(entryError).not.toHaveBeenCalled();
      expect(secondLoad).toHaveBeenCalledTimes(1);
      expect(secondError).not.toHaveBeenCalled();

      const dynLoad = vi.fn(() => {
        throw new SyntaxError('dynamic onLoad syntax');
      });
      const dynError = vi.fn();
      await expect(
        world.engine.evaluateModuleScript({
          url: 'https://a.host/third.js',
          baseUrl: 'https://a.host/',
          onLoad: dynLoad,
          onError: dynError,
        }),
      ).rejects.toThrow('dynamic onLoad syntax');
      expect(dynLoad).toHaveBeenCalledTimes(1);
      expect(dynError).not.toHaveBeenCalled();
      world.engine.dispose();
    } finally {
      consoleError.mockRestore();
    }
  });

  describe('Layer 3 probe safety, deferred moduleUrl, rebuild reuse, prefix import map, and lazy global subscription', () => {
    it('breaks probe loop immediately when last collision empties destructured (zero side effects during load)', async () => {
      let sideEffects = 0;
      const world = createWorld(
        {
          'https://a.host/only-collision.js': `const history = { ok: true };\nexport const value = history;`,
        },
        {
          wrapImporter: async (moduleUrl, next) => {
            const result = await next(moduleUrl);
            // next() only resolves when a module actually evaluates (not on SyntaxError / probe link TypeError).
            sideEffects++;
            return result;
          },
        },
      );

      // Load phase must probe once (SyntaxError for history), rebuild to destructured=[], break immediately,
      // and NEVER execute the module body.
      await world.engine.load('./only-collision.js');
      expect(sideEffects).toBe(0);
      expect(world.importerMock).toHaveBeenCalledTimes(1);

      // Explicit import evaluates the finalized module exactly once.
      const ns = (await world.engine.import('./only-collision.js')) as { code: string };
      expect(sideEffects).toBe(1);
      expect(ns.code).not.toContain('__qk_view');
      expect(ns.code).not.toContain('__probe__');
      world.engine.dispose();
    });

    it('prepends an explicit static sentinel probe import even when runtime specifier is already in the import map', async () => {
      let evaluatedCount = 0;
      const seenProbeCodes: string[] = [];
      const world = createWorld(
        {
          'https://a.host/first.js': `window.first = true;\nexport const a = 1;`,
          'https://a.host/second.js': `const history = 1;\nwindow.second = history;\nexport const b = 2;`,
        },
        {
          wrapImporter: async (moduleUrl, next) => {
            const code = world.codeByUrl.get(moduleUrl)!;
            if (code.includes('sourceURL=https://a.host/second.js')) {
              const runtimeSpec = `${world.engine.instanceKey}/__runtime__`;
              const imports = readInjectedImports();
              // Even though runtimeSpec is already published in the import map, any probe must contain
              // the explicit leading sentinel import of __probe__ so it fails at link stage.
              if (code.includes('/__probe__')) {
                seenProbeCodes.push(code);
                expect(imports[runtimeSpec]).toBeDefined();
                expect(code.startsWith(`import "${world.engine.instanceKey}/__probe__";\n`)).toBe(true);
              }
            }
            const res = await next(moduleUrl);
            if (code.includes('sourceURL=https://a.host/second.js')) {
              evaluatedCount++;
            }
            return res;
          },
        },
      );

      // Publish runtime specifier via first.js
      await world.engine.import('./first.js');
      expect(readInjectedImports()[`${world.engine.instanceKey}/__runtime__`]).toBeDefined();

      // Load second.js while runtime specifier is already published in the import map
      await world.engine.load('./second.js');
      expect(evaluatedCount).toBe(0);
      expect(seenProbeCodes).toHaveLength(2); // round 1: SyntaxError(history), round 2: sentinel link TypeError

      await world.engine.import('./second.js');
      expect(evaluatedCount).toBe(1);
      world.engine.dispose();
    });

    it('defers final moduleUrl creation across multi-collision rebuilds (zero intermediate blobs) and reuses compiled body without recalling resolveHook', async () => {
      const resolveSpy = vi.fn<ResolveHook>((specifier, referrer) => new URL(specifier, referrer).href);
      const world = createWorld(
        {
          'https://a.host/dep.js': `export const x = 1;`,
          'https://a.host/multi.js': [
            `import { x } from './dep.js';`,
            `const history = 1;`,
            `const location = 2;`,
            `window.out = x + history + location;`,
            `export const v = window.out;`,
          ].join('\n'),
        },
        {
          engine: {
            resolveHook: resolveSpy,
          },
        },
      );

      await world.engine.load('./multi.js');

      // resolveHook should have been called once for './multi.js' (entry) and once for './dep.js' — NEVER recalled during rebuilds!
      const depResolveCalls = resolveSpy.mock.calls.filter(([spec]) => spec === './dep.js');
      expect(depResolveCalls).toHaveLength(1);

      // Inspect every created blob for multi.js: 3 probes (history, location, final link check) + 1 final moduleUrl.
      // Zero intermediate non-probe blobs should have been created or revoked!
      const multiBlobs = Array.from(world.codeByUrl.entries()).filter(([, code]) =>
        code.includes('sourceURL=https://a.host/multi.js'),
      );
      const probeBlobs = multiBlobs.filter(([, code]) => code.includes('/__probe__'));
      const finalBlobs = multiBlobs.filter(([, code]) => !code.includes('/__probe__'));
      expect(probeBlobs).toHaveLength(3);
      expect(finalBlobs).toHaveLength(1);
      expect(world.revoked).not.toContain(finalBlobs[0][0]);
      for (const [probeUrl] of probeBlobs) {
        expect(world.revoked).toContain(probeUrl);
      }

      const imports = readInjectedImports();
      expect(imports[`${world.engine.instanceKey}/https://a.host/multi.js`]).toBe(finalBlobs[0][0]);
      expect(finalBlobs[0][1]).toMatch(/const \{ window \} = __qk_view;/);
      world.engine.dispose();
    });

    it('finalizes deferred moduleUrl for inline modules with collisions before execution', async () => {
      const world = createWorld({});
      const ns = (await world.engine.evaluateModuleScript({
        code: `const history = 1;\nwindow.inlineOk = history;\nexport const ok = true;`,
        baseUrl: 'https://a.host/',
      })) as { code: string };

      expect(ns.code).toMatch(/const \{ window \} = __qk_view;/);
      expect(ns.code).not.toMatch(/const \{ [^}]*history[^}]*\} = __qk_view;/);
      const inlineFinalBlobs = Array.from(world.codeByUrl.entries()).filter(
        ([, code]) => code.includes('window.inlineOk = history') && !code.includes('/__probe__'),
      );
      expect(inlineFinalBlobs).toHaveLength(1);
      world.engine.dispose();
    });

    it('does not create a post-dispose final moduleUrl when disposed mid-probe', async () => {
      const probeStarted = createDeferred<void>();
      const releaseProbe = createDeferred<void>();
      const world = createWorld(
        {
          'https://a.host/slow-probe.js': `const history = 1;\nwindow.ok = history;\nexport const x = 1;`,
        },
        {
          wrapImporter: async (moduleUrl, next) => {
            const code = world.codeByUrl.get(moduleUrl)!;
            if (code.includes('/__probe__')) {
              probeStarted.resolve();
              await releaseProbe.promise;
            }
            return next(moduleUrl);
          },
        },
      );

      const loadPromise = world.engine.load('./slow-probe.js');
      await probeStarted.promise;
      world.engine.dispose();
      releaseProbe.resolve();

      await expect(loadPromise).rejects.toMatchObject({ code: 'compartment-disposed' });
      const finalBlobs = Array.from(world.codeByUrl.values()).filter(
        (code) => code.includes('sourceURL=https://a.host/slow-probe.js') && !code.includes('/__probe__'),
      );
      expect(finalBlobs).toHaveLength(0);
    });

    it('matches app import map trailing-slash prefixes by longest match, handles overrides, and clears on dispose', async () => {
      const world = createWorld({
        'https://a.host/main.js': [
          `import a from 'pkg/sub/deep/file.js';`,
          `import b from 'pkg/other.js';`,
          `import c from 'pkg/exact';`,
          `import d from './rel.js';`,
          `export const all = [a, b, c, d];`,
        ].join('\n'),
        'https://cdn.host/pkg-v2/file.js': `export default 'deep';`,
        'https://cdn.host/pkg-v1/other.js': `export default 'other';`,
        'https://cdn.host/exact.js': `export default 'exact';`,
        'https://a.host/rel.js': `export default 'rel';`,
      });

      // Initial map: exact entry + short prefix + longer prefix
      world.engine.registerImportMap(
        JSON.stringify({
          imports: {
            'pkg/': 'https://cdn.host/pkg-v0/',
            'pkg/sub/deep/': 'https://cdn.host/pkg-v2/',
            'pkg/exact': 'https://cdn.host/exact.js',
          },
        }),
        'https://a.host/',
      );
      // Second map overrides 'pkg/' prefix
      world.engine.registerImportMap(
        JSON.stringify({
          imports: {
            'pkg/': 'https://cdn.host/pkg-v1/',
          },
        }),
        'https://a.host/',
      );

      const ns = (await world.engine.import('./main.js')) as { code: string };
      expect(ns.code).toContain(`${world.engine.instanceKey}/https://cdn.host/pkg-v2/file.js`);
      expect(ns.code).toContain(`${world.engine.instanceKey}/https://cdn.host/pkg-v1/other.js`);
      expect(ns.code).toContain(`${world.engine.instanceKey}/https://cdn.host/exact.js`);
      expect(ns.code).toContain(`${world.engine.instanceKey}/https://a.host/rel.js`);

      world.engine.dispose();
    });

    it('lazily subscribes subscribeGlobalSets on first track(), ignores Symbol keys, rolls back on throw, and unsubscribes on synchronous dispose', async () => {
      let listener: ((p: PropertyKey) => void) | undefined;
      const unsubscribe = vi.fn();
      const subscribeGlobalSets = vi.fn((cb: (p: PropertyKey) => void) => {
        listener = cb;
        return unsubscribe;
      });

      const world = createWorld(
        {
          'https://a.host/plain.js': `console.log(window);\nexport const x = 1;`,
        },
        {
          engine: { subscribeGlobalSets },
        },
      );

      // Zero calls on constructor or normal modules without dunder live bindings
      expect(subscribeGlobalSets).not.toHaveBeenCalled();
      await world.engine.import('./plain.js');
      expect(subscribeGlobalSets).not.toHaveBeenCalled();

      // First track() triggers synchronous subscription once
      const refresh1 = vi.fn();
      const refresh2 = vi.fn();
      world.getInstance().track(refresh1);
      expect(subscribeGlobalSets).toHaveBeenCalledTimes(1);
      world.getInstance().track(refresh2);
      expect(subscribeGlobalSets).toHaveBeenCalledTimes(1);

      // Symbol keys are ignored without stringifying or invoking refreshers
      const sym = Symbol('__VUE_OPTIONS_API__');
      listener!(sym);
      listener!('plainProp');
      expect(refresh1).not.toHaveBeenCalled();
      expect(refresh2).not.toHaveBeenCalled();

      // Dunder string keys trigger all refreshers
      listener!('__VUE_OPTIONS_API__');
      expect(refresh1).toHaveBeenCalledTimes(1);
      expect(refresh2).toHaveBeenCalledTimes(1);

      world.engine.dispose();
      expect(unsubscribe).toHaveBeenCalledTimes(1);

      // Rollback when subscribeGlobalSets synchronously throws, allowing a retry
      let shouldThrow = true;
      let retryListener: ((p: PropertyKey) => void) | undefined;
      const retryUnsub = vi.fn();
      const throwingSubscribe = vi.fn((cb: (p: PropertyKey) => void) => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('subscribe failed');
        }
        retryListener = cb;
        return retryUnsub;
      });
      const world2 = createWorld({}, { engine: { subscribeGlobalSets: throwingSubscribe } });
      const failedRefresh = vi.fn();
      expect(() => world2.getInstance().track(failedRefresh)).toThrow('subscribe failed');
      const okRefresh = vi.fn();
      world2.getInstance().track(okRefresh);
      retryListener!('__FLAG__');
      expect(failedRefresh).not.toHaveBeenCalled();
      expect(okRefresh).toHaveBeenCalledTimes(1);
      world2.engine.dispose();
      expect(retryUnsub).toHaveBeenCalledTimes(1);

      // Immediate unsubscribe when subscribeGlobalSets synchronously triggers dispose()
      const syncDisposeUnsub = vi.fn();
      let world3!: MockWorld;
      world3 = createWorld(
        {},
        {
          engine: {
            subscribeGlobalSets: () => {
              world3.engine.dispose();
              return syncDisposeUnsub;
            },
          },
        },
      );
      world3.getInstance().track(vi.fn());
      expect(syncDisposeUnsub).toHaveBeenCalledTimes(1);
    });

    it('skips probing clean modules with function-local candidate declarations and inline sourcemaps', async () => {
      const encodedMap = Buffer.from(
        JSON.stringify({ version: 3, sources: ['./clean.ts'], mappings: 'AAAA', names: ['const history = 1'] }),
        'utf-8',
      ).toString('base64');
      const executed: string[] = [];
      const world = createWorld(
        {
          'https://a.host/clean.js': [
            `export function helper() {`,
            `  var history = 1;`,
            `  const location = 2;`,
            `  return history + location;`,
            `}`,
            `export const run = () => {`,
            `  var window = { ok: true };`,
            `  return window.ok;`,
            `};`,
            `export const read = () => window.location;`,
            `//# sourceMappingURL=data:application/json;base64,${encodedMap}`,
          ].join('\n'),
        },
        {
          // The default mock importer uses a scope-unaware regex; for valid function-local shadowing,
          // simulate real JS execution directly while still counting every importer invocation.
          wrapImporter: async (moduleUrl) => {
            const code = world.codeByUrl.get(moduleUrl)!;
            executed.push(code);
            return { moduleUrl, code };
          },
        },
      );

      await world.engine.load('./clean.js');
      // Zero probe calls for a provably non-colliding module (only 2 blobs: runtime + clean.js)
      expect(executed).toHaveLength(0);
      expect(world.codeByUrl.size).toBe(2);

      const ns = (await world.engine.import('./clean.js')) as { code: string };
      expect(executed).toHaveLength(1);
      expect(ns.code).toMatch(/const \{ [^}]*window[^}]*\} = __qk_view;/);
      world.engine.dispose();
    });
  });
});
