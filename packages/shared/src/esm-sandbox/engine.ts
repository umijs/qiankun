/**
 * Per-instance ESM mechanism behind the Compartment module facade.
 */
import { noop } from 'lodash';
import type { Fetch } from '../fetch-utils/utils';
import { QiankunError } from '../reporter/QiankunError';
import { Deferred, keys } from '../utils';
import { assertEsmSupport } from './capability';
import { hasPossibleTopLevelCollision, isLiveBindableDunderName } from './identifier-scan';
import { injectImportMapEntries } from './import-map-registry';
import {
  createRandomHex,
  type EsmInstance,
  type InstanceHandle,
  registerEsmInstance,
  unregisterEsmInstance,
} from './instance-registry';
import { prepareEsmLexer } from './lexer';
import { linkModuleSourceCode, relocateModuleSourceInstanceKey } from './precompile';
import {
  assembleModuleRewrite,
  buildSyntheticSpecifier,
  type CompiledModuleBody,
  compileModuleBody,
  esmInternalPrefix,
  runtimeModuleSubpath,
} from './rewrite';
import type {
  CompartmentModuleFacade,
  DocumentModule,
  ImportHook,
  ModuleDescriptor,
  ModuleNamespace,
  Modules,
  ModuleScriptInput,
  ModuleSource,
  ResolveHook,
} from './types';
import { findTrailingSourceMappingUrl } from './source-map';
import { isViteClientUrl, viteClientStubSource } from './vite-client-stub';

export type EsmSandboxEngineOpts = {
  appName: string;
  instanceId: number;
  /** Entry HTML URL: root resolution base for import/load and base-less dynamic imports. */
  entryUrl: string;
  fetch: Fetch;
  getGlobalsView: () => Record<string, unknown>;
  globalsBaseSet: readonly string[];
  modules?: Modules;
  resolveHook?: ResolveHook;
  importHook?: ImportHook;
  /** Layer-4 terminology alias for importHook. */
  loadHook?: ImportHook;
  /**
   * Host adapter for the legacy dependencymap resolver. A match is materialized
   * as a redirect descriptor rather than changing resolveHook semantics.
   */
  materializeRedirect?: (fullSpecifier: string) => string | undefined;
  subscribeGlobalSets?: (listener: (p: PropertyKey) => void) => () => void;
  isLifecycleNamespace?: (ns: ModuleNamespace) => boolean;
  /**
   * Optional CSP nonce applied to inline `<script type="importmap">` elements and
   * capability probe scripts when the module graph requires dynamic import maps
   * (static circular dependencies or typed static imports).
   */
  cspNonce?: string;
  moduleImporter?: (moduleUrl: string) => Promise<ModuleNamespace>;
  createModuleUrl?: (code: string) => string;
  revokeModuleUrl?: (moduleUrl: string) => void;
};

type Module = {
  /** Cache identity: canonical descriptor key partitioned by credential context. */
  cacheKey: string;
  /** Canonical descriptor key (an inline module uses its unique inline key). */
  url: string;
  loadContext: ModuleLoadContext;
  /** Static dependency specifiers retained after source strings are dropped. */
  deps: readonly string[];
  /** Retained only until moduleUrl is finalized. */
  source?: ModuleSource;
  /** Ephemeral inline module scripts have no import-map specifier and can revoke their blob URL after execution. */
  isInline?: boolean;
  /** Typed-dependency mappings (specifier -> native URL) awaiting publication with this module's graph. */
  pendingTypedEntries: Map<string, string>;
  /** Resolved static JS dependency targets populated during graph collection. */
  resolvedDeps: Map<string, Module>;
  moduleUrl: string | undefined;
  compiledBody?: CompiledModuleBody;
  probed: boolean;
  probePromise?: Promise<void>;
  namespace?: ModuleNamespace;
  isNamespaceBridge?: boolean;
};

type ModuleScriptTask = {
  url?: string;
  explicitEntry: boolean;
  modulePromise: Promise<Module>;
  onLoad?: () => void;
  onError?: (error: unknown) => void;
};

type ModuleCredentialsKey = NonNullable<RequestInit['credentials']>;

type ModuleLoadContext = Readonly<{
  credentialsKey: ModuleCredentialsKey;
  credentials?: RequestInit['credentials'];
  /** Synthetic import-map namespace for this credential context. */
  instanceKey: string;
  /** Direct blob URL of this credential context's runtime module. */
  runtimeModuleUrl: string;
}>;

/**
 * A module-local nonce distinguishes independently bundled qiankun copies; the
 * per-engine nonce below prevents collisions within one copy without relying on
 * a resettable counter.
 */
const syntheticKeyCopyNonce = createRandomHex(8);

const defaultModuleImporter = (moduleUrl: string): Promise<ModuleNamespace> =>
  import(/* webpackIgnore: true */ /* @vite-ignore */ moduleUrl) as Promise<ModuleNamespace>;

const defaultCreateModuleUrl = (code: string): string =>
  URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));

const defaultRevokeModuleUrl = (moduleUrl: string): void => {
  URL.revokeObjectURL(moduleUrl);
};

const redeclarationPatterns = [
  /Identifier '(.+?)' has already been declared/,
  /redeclaration of (?:\S+ )?['"]?([A-Za-z_$][\w$]*)['"]?/,
  /Cannot declare a (?:(?:lexical|const|let) variable|class) twice: '(.+?)'/,
  /Cannot declare a (?:var variable|function) that shadows .+?:? '(.+?)'/,
];

const extractRedeclaredIdentifier = (error: unknown): string | undefined => {
  const message = error instanceof Error ? error.message : String(error);
  for (const pattern of redeclarationPatterns) {
    const matched = pattern.exec(message);
    if (matched) return matched[1];
  }
  return undefined;
};

const isUrlLikeSpecifier = (specifier: string): boolean =>
  specifier.startsWith('/') ||
  specifier.startsWith('./') ||
  specifier.startsWith('../') ||
  /^[a-z][a-z0-9+.-]*:/i.test(specifier);

const normalizeBaseUrl = (url: string): string =>
  new URL(url, typeof location === 'undefined' ? undefined : location.href).href;

const isModuleSource = (source: string | ModuleSource): source is ModuleSource => typeof source !== 'string';

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

const isValidModuleSource = (value: unknown): value is ModuleSource => {
  if (value === null || typeof value !== 'object') return false;
  const source = value as Partial<ModuleSource>;
  return (
    typeof source.instanceKey === 'string' &&
    typeof source.source === 'string' &&
    typeof source.code === 'string' &&
    isStringArray(source.deps) &&
    isStringArray(source.typedDeps) &&
    isStringArray(source.destructured) &&
    typeof source.importMetaUrl === 'string'
  );
};

const assertModuleDescriptor = (specifier: string, descriptor: unknown): ModuleDescriptor => {
  if (descriptor === null || typeof descriptor !== 'object') {
    throw new QiankunError(
      `module hook for ${specifier} did not return a module descriptor`,
      'module-descriptor-invalid',
    );
  }

  const fields = ['source', 'namespace', 'specifier'].filter((field) => field in descriptor);
  if (fields.length !== 1) {
    throw new QiankunError(
      `module descriptor for ${specifier} must contain exactly one of source, namespace or specifier`,
      'module-descriptor-invalid',
    );
  }

  const candidate = descriptor as Record<string, unknown>;
  if ('source' in candidate && typeof candidate.source !== 'string' && !isValidModuleSource(candidate.source)) {
    throw new QiankunError(
      `module descriptor source for ${specifier} must be a string or ModuleSource`,
      'module-descriptor-invalid',
    );
  }
  if (
    'namespace' in candidate &&
    (candidate.namespace === null || typeof candidate.namespace !== 'object' || Array.isArray(candidate.namespace))
  ) {
    throw new QiankunError(
      `module descriptor namespace for ${specifier} must be a module namespace object`,
      'module-descriptor-invalid',
    );
  }
  if ('specifier' in candidate && (typeof candidate.specifier !== 'string' || candidate.specifier.length === 0)) {
    throw new QiankunError(
      `module descriptor redirect for ${specifier} must be a non-empty specifier`,
      'module-descriptor-invalid',
    );
  }
  return descriptor as ModuleDescriptor;
};

const hasSelfLoop = (module: Module): boolean => {
  for (const child of module.resolvedDeps.values()) {
    if (child === module) return true;
  }
  return false;
};

const isCyclicScc = (scc: readonly Module[]): boolean => scc.length > 1 || (scc.length === 1 && hasSelfLoop(scc[0]));

/**
 * Tarjan's strongly connected components over the unpublished subgraph.
 * Returns components in dependency-first (reverse topological) order so every
 * edge leaving a component targets either an earlier component or an already
 * published module.
 */
function computeStronglyConnectedComponents(
  unpublished: readonly Module[],
  unpublishedSet: ReadonlySet<Module>,
): Module[][] {
  let nextIndex = 0;
  const indexMap = new Map<Module, number>();
  const lowlinkMap = new Map<Module, number>();
  const onStack = new Set<Module>();
  const stack: Module[] = [];
  const sccs: Module[][] = [];

  const strongConnect = (node: Module): void => {
    const index = nextIndex++;
    indexMap.set(node, index);
    lowlinkMap.set(node, index);
    stack.push(node);
    onStack.add(node);

    for (const child of node.resolvedDeps.values()) {
      if (!unpublishedSet.has(child)) continue;
      const childIndex = indexMap.get(child);
      if (childIndex === undefined) {
        strongConnect(child);
        lowlinkMap.set(node, Math.min(lowlinkMap.get(node)!, lowlinkMap.get(child)!));
      } else if (onStack.has(child)) {
        lowlinkMap.set(node, Math.min(lowlinkMap.get(node)!, childIndex));
      }
    }

    if (lowlinkMap.get(node) === index) {
      const component: Module[] = [];
      while (stack.length > 0) {
        const member = stack.pop()!;
        onStack.delete(member);
        component.push(member);
        if (member === node) break;
      }
      sccs.push(component);
    }
  };

  for (const node of unpublished) {
    if (!indexMap.has(node)) {
      strongConnect(node);
    }
  }

  return sccs;
}

const isCapabilityError = (error: unknown): boolean =>
  error instanceof QiankunError && (error.code === 'esm-unsupported' || error.code === 'esm-capability-check-failed');

export class EsmSandboxEngine implements CompartmentModuleFacade {
  readonly instanceKey: string;

  private options: EsmSandboxEngineOpts | undefined;

  private readonly appName: string;

  private get opts(): EsmSandboxEngineOpts {
    this.assertAlive();
    return this.options!;
  }

  private readonly globalsBaseSet: Set<string>;

  private resolveHook: ResolveHook;

  private importHook: ImportHook | undefined;

  private readonly modules: Map<string, ModuleDescriptor>;

  private readonly descriptorPromises = new Map<string, Promise<ModuleDescriptor>>();

  private readonly moduleLoadContexts = new Map<ModuleCredentialsKey, ModuleLoadContext>();

  private readonly defaultModuleLoadContext: ModuleLoadContext;

  private moduleImporter: (moduleUrl: string) => Promise<ModuleNamespace>;

  private createModuleUrl: (code: string) => string;

  private revokeModuleUrl: (moduleUrl: string) => void;

  private readonly createdModuleUrls = new Set<string>();

  private readonly appImportMap = new Map<string, string>();

  private appImportMapPrefixes: Array<[string, string]> = [];

  private readonly compiledBodies = new WeakMap<ModuleSource, CompiledModuleBody>();

  private readonly modulePromises = new Map<string, Promise<Module>>();

  private readonly excludedNames = new Map<string, Set<string>>();

  private readonly preloadedSources = new Map<string, Promise<string>>();

  private readonly disposeController = new AbortController();

  private readonly releaseImportMaps = new Set<() => void>();

  private readonly moduleScriptTasks: ModuleScriptTask[] = [];

  private entryDeferred: Deferred<ModuleNamespace | undefined> | undefined = new Deferred();

  private sealed = false;

  private disposed = false;

  private readonly liveBindingRefreshers = new Set<(view?: Record<string, unknown>) => void>();

  private unsubscribeGlobalSets: (() => void) | undefined;

  private inlineModuleSeq = 0;

  private namespaceSeq = 0;

  private warnedTypedModule = false;

  private readonly entryBaseUrl: string;

  private readonly namespaceDescriptors = new Map<string, ModuleNamespace>();

  readonly instanceHandle: InstanceHandle;

  constructor(opts: EsmSandboxEngineOpts) {
    if (opts.importHook && opts.loadHook && opts.importHook !== opts.loadHook) {
      throw new QiankunError(
        'importHook and loadHook must reference the same hook when both are provided',
        'module-hooks-conflict',
      );
    }

    this.options = opts;
    this.appName = opts.appName;
    this.entryDeferred!.promise.catch(noop);
    this.entryBaseUrl = normalizeBaseUrl(opts.entryUrl);
    this.instanceKey = `${esmInternalPrefix}${opts.appName.replace(/[^\w-]/g, '_')}_${
      opts.instanceId
    }_${syntheticKeyCopyNonce}_${createRandomHex(8)}__`;
    this.globalsBaseSet = new Set(opts.globalsBaseSet);
    this.modules = new Map(Object.entries(opts.modules ?? {}));
    this.resolveHook = opts.resolveHook ?? this.defaultResolveHook;
    this.importHook = opts.importHook ?? opts.loadHook;
    this.moduleImporter = opts.moduleImporter ?? defaultModuleImporter;
    this.createModuleUrl = opts.createModuleUrl ?? defaultCreateModuleUrl;
    this.revokeModuleUrl = opts.revokeModuleUrl ?? defaultRevokeModuleUrl;

    const getGlobalsView = (): Record<string, unknown> => this.opts.getGlobalsView();
    const instance: EsmInstance = {
      get view() {
        return getGlobalsView();
      },
      resolve: (specifier, baseUrl) => this.resolveModuleSpecifier(specifier, baseUrl ?? this.entryBaseUrl),
      dynamicImport: (credentialsKey, specifier, ...args) => this.dynamicImport(credentialsKey, specifier, ...args),
      track: (refresh) => {
        this.trackLiveBinding(refresh);
      },
      getNamespace: (token) => this.namespaceDescriptors.get(token),
    };
    this.instanceHandle = registerEsmInstance(instance);

    try {
      this.defaultModuleLoadContext = Object.freeze({
        credentialsKey: 'same-origin',
        instanceKey: this.instanceKey,
        runtimeModuleUrl: this.createRuntimeModuleUrl('same-origin'),
      });
    } catch (error) {
      unregisterEsmInstance(this.instanceHandle.token);
      throw error;
    }
    this.moduleLoadContexts.set(this.defaultModuleLoadContext.credentialsKey, this.defaultModuleLoadContext);
  }

  registerImportMap(mapText: string, baseUrl: string): void {
    this.assertAlive();
    try {
      const parsed = JSON.parse(mapText) as {
        imports?: Record<string, string>;
        scopes?: Record<string, Record<string, string>>;
      };
      if (parsed.scopes && keys(parsed.scopes).length > 0) {
        console.warn(`[qiankun] scopes of the import map of app ${this.opts.appName} are not supported yet, ignored`);
      }
      const imports = parsed.imports ?? {};
      let prefixesDirty = false;
      for (const specifier of keys(imports)) {
        this.appImportMap.set(specifier, new URL(imports[specifier], baseUrl).href);
        if (specifier.endsWith('/')) {
          prefixesDirty = true;
        }
      }
      if (prefixesDirty) {
        this.rebuildAppImportMapPrefixes();
      }
    } catch (e) {
      console.error(`[qiankun] failed to parse the import map of app ${this.opts.appName}`, e);
    }
  }

  registerDocumentModule(script: DocumentModule): void {
    this.assertAlive();
    if (this.sealed) {
      throw new QiankunError(
        `document module registration for app ${this.opts.appName} is already sealed`,
        'module-registration-sealed',
      );
    }

    const { isEntry, url, onLoad, onError } = script;
    const modulePromise = this.createModuleTaskPromise(script);

    this.moduleScriptTasks.push({ url, explicitEntry: !!isEntry, modulePromise, onLoad, onError });
  }

  async evaluateModuleScript(script: ModuleScriptInput): Promise<ModuleNamespace> {
    this.assertAlive();
    let module: Module;
    try {
      module = await this.createModuleTaskPromise(script);
      this.assertAlive();
    } catch (e) {
      if (!this.disposed) script.onError?.(e);
      throw e;
    }

    let namespace: ModuleNamespace;
    try {
      namespace = await this.executeModule(module);
      this.assertAlive();
    } catch (e) {
      if (!this.disposed) {
        // Per HTML spec, module parse/instantiation errors fire 'error'; runtime throws / TLA rejections fire 'load'.
        // Native import() merges link/parse/eval into one rejection, so SyntaxError is the closest available heuristic
        // (runtime SyntaxError like JSON.parse() or failed native typed imports may deviate).
        if (e instanceof SyntaxError) {
          script.onError?.(e);
        } else {
          script.onLoad?.();
        }
      }
      throw e;
    }

    script.onLoad?.();
    return namespace;
  }

  importDocumentModules(): Promise<ModuleNamespace | undefined> {
    this.assertAlive();
    const entryDeferred = this.entryDeferred!;
    if (!this.sealed) {
      this.sealed = true;
      if (this.moduleScriptTasks.length > 0) {
        void this.executeModuleScripts(entryDeferred).catch((e: unknown) => {
          if (!entryDeferred.isSettled()) entryDeferred.reject(e);
        });
      } else {
        entryDeferred.resolve(undefined);
      }
    }
    return entryDeferred.promise;
  }

  async load(specifier: string): Promise<void> {
    this.assertAlive();
    const fullSpecifier = this.resolveModuleSpecifier(specifier, this.entryBaseUrl);
    await this.prepareResolvedModule(fullSpecifier);
  }

  preloadModule(url: string, credentials?: RequestCredentials, signal?: AbortSignal): void {
    if (this.disposed || signal?.aborted || this.importHook) return;

    let fullSpecifier: string;
    try {
      fullSpecifier = this.resolveModuleSpecifier(url, this.entryBaseUrl);
    } catch {
      return;
    }

    if (this.modules.has(fullSpecifier)) return;
    const targetUrl = this.opts.materializeRedirect?.(fullSpecifier) ?? fullSpecifier;
    if (isViteClientUrl(targetUrl)) return;

    const credentialsKey: ModuleCredentialsKey = credentials ?? 'same-origin';
    const preloadKey = JSON.stringify([credentialsKey, targetUrl]);
    if (
      this.preloadedSources.has(preloadKey) ||
      this.descriptorPromises.has(preloadKey) ||
      this.modulePromises.has(preloadKey)
    ) {
      return;
    }

    const state: { tracked?: Promise<string> } = {};
    const controller = new AbortController();
    const onDispose = () => controller.abort(this.disposeController.signal.reason);
    const onCallerAbort = () => {
      if (state.tracked && this.preloadedSources.get(preloadKey) === state.tracked) {
        this.preloadedSources.delete(preloadKey);
      }
      controller.abort(signal?.reason);
    };
    this.disposeController.signal.addEventListener('abort', onDispose, { once: true });
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    const cleanupListeners = () => {
      this.disposeController.signal.removeEventListener('abort', onDispose);
      signal?.removeEventListener('abort', onCallerAbort);
    };

    const init: RequestInit = { signal: controller.signal };
    if (credentials !== undefined) {
      init.credentials = credentials;
    }

    let sourcePromise: Promise<string>;
    try {
      sourcePromise = Promise.resolve(this.opts.fetch(targetUrl, init)).then((res) => res.text());
    } catch {
      cleanupListeners();
      return;
    }

    const tracked = sourcePromise.then(
      (source) => {
        cleanupListeners();
        return source;
      },
      (error: unknown) => {
        cleanupListeners();
        if (this.preloadedSources.get(preloadKey) === tracked) {
          this.preloadedSources.delete(preloadKey);
        }
        throw error;
      },
    );
    state.tracked = tracked;
    // Swallow orphan preload failures to avoid unhandled rejections when the module is never imported.
    tracked.catch(noop);
    this.preloadedSources.set(preloadKey, tracked);
  }

  async import(specifier: string): Promise<ModuleNamespace> {
    this.assertAlive();
    return this.importFrom(specifier, this.entryBaseUrl);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const disposedError = new QiankunError(
      `ESM sandbox engine of app ${this.appName} has been disposed`,
      'compartment-disposed',
    );
    const errors: unknown[] = [];
    this.disposeController.abort(disposedError);
    this.preloadedSources.clear();
    this.unsubscribeGlobalSets?.();
    this.unsubscribeGlobalSets = undefined;
    // Reset module-level live dunder-global bindings (`let { __X__ } = ...`) to undefined so
    // irrevocable Browser Module Map scopes do not retain disposed app globals forever.
    const emptyView = Object.create(null) as Record<string, unknown>;
    this.liveBindingRefreshers.forEach((refresh) => {
      try {
        refresh(emptyView);
      } catch {
        // Ignore modules whose bindings cannot be refreshed during teardown.
      }
    });
    this.liveBindingRefreshers.clear();
    this.namespaceDescriptors.clear();
    unregisterEsmInstance(this.instanceHandle.token);
    this.createdModuleUrls.forEach((moduleUrl) => {
      try {
        this.revokeModuleUrl(moduleUrl);
      } catch (error) {
        errors.push(error);
      }
    });
    this.createdModuleUrls.clear();
    this.releaseImportMaps.forEach((release) => {
      try {
        release();
      } catch (error) {
        errors.push(error);
      }
    });
    this.releaseImportMaps.clear();
    this.globalsBaseSet.clear();
    this.modules.clear();
    this.appImportMap.clear();
    this.appImportMapPrefixes.length = 0;
    this.moduleLoadContexts.clear();
    this.excludedNames.clear();
    this.descriptorPromises.clear();
    this.modulePromises.clear();
    this.moduleScriptTasks.length = 0;
    this.entryDeferred?.reject(disposedError);
    this.entryDeferred = undefined;
    this.options = undefined;
    this.resolveHook = this.defaultResolveHook;
    this.importHook = undefined;
    this.moduleImporter = defaultModuleImporter;
    this.createModuleUrl = defaultCreateModuleUrl;
    this.revokeModuleUrl = defaultRevokeModuleUrl;
    if (errors.length > 0) throw errors[0];
  }

  private track(moduleUrl: string): string {
    if (this.disposed) {
      this.revokeModuleUrl(moduleUrl);
      this.assertAlive();
    }
    this.createdModuleUrls.add(moduleUrl);
    return moduleUrl;
  }

  private assertAlive(): void {
    if (this.disposed) {
      throw new QiankunError(`ESM sandbox engine of app ${this.appName} has been disposed`, 'compartment-disposed');
    }
  }

  private readonly defaultResolveHook: ResolveHook = (specifier, referrer) => {
    const mapped = this.matchAppImportMap(specifier);
    if (mapped) return mapped;

    // A modules entry may intentionally use a bare canonical key.
    if (this.modules.has(specifier)) return specifier;

    if (isUrlLikeSpecifier(specifier)) {
      return new URL(specifier, referrer).href;
    }

    throw new QiankunError(
      `failed to resolve the bare specifier '${specifier}' imported from ${referrer}: no import map entry found in app ${this.opts.appName}`,
      'module-unresolved',
    );
  };

  private readonly defaultImportHook = async (
    fullSpecifier: string,
    loadContext: ModuleLoadContext,
  ): Promise<ModuleDescriptor> => {
    await prepareEsmLexer();
    this.assertAlive();
    const source = await this.fetchModuleSource(fullSpecifier, loadContext);
    this.assertAlive();
    const moduleSource = this.compileModuleSource(
      this.getModuleCacheKey(fullSpecifier, loadContext),
      source,
      fullSpecifier,
      loadContext.instanceKey,
    );
    return { source: moduleSource };
  };

  private getModuleLoadContext(credentials: RequestInit['credentials']): ModuleLoadContext {
    const credentialsKey = credentials ?? 'same-origin';
    const existing = this.moduleLoadContexts.get(credentialsKey);
    if (existing) return existing;

    const loadContext: ModuleLoadContext = Object.freeze({
      credentialsKey,
      credentials: credentialsKey,
      instanceKey: `${this.instanceKey}credentials_${credentialsKey}__`,
      runtimeModuleUrl: this.createRuntimeModuleUrl(credentialsKey),
    });
    this.moduleLoadContexts.set(credentialsKey, loadContext);
    return loadContext;
  }

  private createRuntimeModuleUrl(credentialsKey: ModuleCredentialsKey): string {
    // Look up the registry entry on demand instead of binding `const instance = ...` at module scope,
    // so the irrevocable Browser Module Map entry never retains EsmSandboxEngine after dispose().
    const lookup = `globalThis[${JSON.stringify(this.instanceHandle.accessorKey)}]`;
    const token = JSON.stringify(this.instanceHandle.token);
    const runtimeModuleSource = [
      `const __qk_get = (required) => ${lookup}(${token}, required);`,
      'export const __qk_view = __qk_get(true).view;',
      'export const __qk_resolve = (specifier, baseUrl) => __qk_get(true).resolve(specifier, baseUrl);',
      `export const __qk_dynamic_import = async (specifier, ...args) => __qk_get(true).dynamicImport(${JSON.stringify(
        credentialsKey,
      )}, specifier, ...args);`,
      'export const __qk_track = (refresh) => __qk_get(false)?.track(refresh);',
      'export const __qk_get_namespace = (nsToken) => __qk_get(false)?.getNamespace(nsToken);',
    ].join('\n');
    return this.track(this.createModuleUrl(runtimeModuleSource));
  }

  private getModuleCacheKey(fullSpecifier: string, loadContext: ModuleLoadContext): string {
    return JSON.stringify([loadContext.credentialsKey, fullSpecifier]);
  }

  private resolveModuleSpecifier(specifier: string, referrer: string): string {
    this.assertAlive();
    if (specifier.startsWith(esmInternalPrefix)) {
      throw new QiankunError(
        `synthetic specifier ${specifier} is not allowed in application code of ${this.opts.appName}`,
        'module-specifier-reserved',
      );
    }

    const resolved = this.resolveHook(specifier, referrer);
    if (typeof resolved !== 'string' || resolved.length === 0) {
      throw new QiankunError(
        `resolveHook for '${specifier}' imported from ${referrer} did not return a specifier`,
        'module-resolve-invalid',
      );
    }
    if (resolved.startsWith(esmInternalPrefix)) {
      throw new QiankunError(
        `resolveHook returned a reserved synthetic specifier ${resolved}`,
        'module-specifier-reserved',
      );
    }
    return resolved;
  }

  private trackLiveBinding(refresh: (view?: Record<string, unknown>) => void): void {
    if (this.disposed) return;

    const alreadyTracked = this.liveBindingRefreshers.has(refresh);
    this.liveBindingRefreshers.add(refresh);

    if (!this.unsubscribeGlobalSets) {
      const subscribe = this.options?.subscribeGlobalSets;
      if (!subscribe) return;

      let unsubscribe: (() => void) | undefined;
      try {
        unsubscribe = subscribe((p) => {
          if (this.liveBindingRefreshers.size === 0 || typeof p !== 'string' || !isLiveBindableDunderName(p)) return;
          this.liveBindingRefreshers.forEach((fn) => fn());
        });
      } catch (e) {
        if (!alreadyTracked) {
          this.liveBindingRefreshers.delete(refresh);
        }
        throw e;
      }

      this.finalizeGlobalSetSubscription(unsubscribe);
    }
  }

  private finalizeGlobalSetSubscription(unsubscribe: () => void): void {
    if (this.disposed || this.unsubscribeGlobalSets) {
      unsubscribe();
    } else {
      this.unsubscribeGlobalSets = unsubscribe;
    }
  }

  private rebuildAppImportMapPrefixes(): void {
    const prefixes: Array<[string, string]> = [];
    this.appImportMap.forEach((value, key) => {
      if (key.endsWith('/')) {
        prefixes.push([key, value]);
      }
    });
    prefixes.sort((a, b) => b[0].length - a[0].length);
    this.appImportMapPrefixes = prefixes;
  }

  private matchAppImportMap(specifier: string): string | undefined {
    const exact = this.appImportMap.get(specifier);
    if (exact) return exact;

    const prefixes = this.appImportMapPrefixes;
    if (prefixes.length === 0) return undefined;

    for (let i = 0; i < prefixes.length; i++) {
      const [prefix, target] = prefixes[i];
      if (specifier.startsWith(prefix)) {
        return target + specifier.slice(prefix.length);
      }
    }

    return undefined;
  }

  private getModuleDescriptor(fullSpecifier: string, loadContext: ModuleLoadContext): Promise<ModuleDescriptor> {
    let descriptor = this.modules.get(fullSpecifier);
    if (!descriptor) {
      const redirect = this.opts.materializeRedirect?.(fullSpecifier);
      if (redirect && redirect !== fullSpecifier) {
        descriptor = { specifier: redirect };
        this.modules.set(fullSpecifier, descriptor);
      }
    }

    // Explicit descriptors and custom hooks describe one canonical graph and stay
    // memoized by specifier. For the default network hook, modulePromises already
    // memoizes by (specifier, credentials) so caching here would only retain dead source strings.
    const shouldMemoizeDescriptor = Boolean(descriptor || this.importHook);
    if (!shouldMemoizeDescriptor) {
      return Promise.resolve()
        .then(() => {
          this.assertAlive();
          return this.defaultImportHook(fullSpecifier, loadContext);
        })
        .then((imported) => {
          this.assertAlive();
          return assertModuleDescriptor(fullSpecifier, imported);
        });
    }

    let pending = this.descriptorPromises.get(fullSpecifier);
    if (!pending) {
      pending = descriptor
        ? Promise.resolve(assertModuleDescriptor(fullSpecifier, descriptor))
        : Promise.resolve()
            .then(() => {
              this.assertAlive();
              return this.importHook!(fullSpecifier);
            })
            .then((imported) => {
              this.assertAlive();
              return assertModuleDescriptor(fullSpecifier, imported);
            });
      this.descriptorPromises.set(fullSpecifier, pending);
      pending.catch(noop);
    }
    return pending;
  }

  private ensureModule(
    fullSpecifier: string,
    redirectTrail: string[] = [],
    loadContext: ModuleLoadContext = this.defaultModuleLoadContext,
  ): Promise<Module> {
    if (redirectTrail.includes(fullSpecifier)) {
      throw new QiankunError(
        `module redirect cycle: ${[...redirectTrail, fullSpecifier].join(' -> ')}`,
        'module-redirect-cycle',
      );
    }

    const cacheKey = this.getModuleCacheKey(fullSpecifier, loadContext);
    let pending = this.modulePromises.get(cacheKey);
    if (!pending) {
      pending = this.createModule(fullSpecifier, redirectTrail, loadContext);
      this.modulePromises.set(cacheKey, pending);
      pending.catch(noop);
    }
    return pending;
  }

  private async createModule(
    fullSpecifier: string,
    redirectTrail: string[],
    loadContext: ModuleLoadContext,
  ): Promise<Module> {
    this.assertAlive();
    const descriptor = await this.getModuleDescriptor(fullSpecifier, loadContext);
    this.assertAlive();

    if (descriptor.specifier !== undefined) {
      const target = this.resolveModuleSpecifier(descriptor.specifier, fullSpecifier);
      const module = await this.ensureModule(target, [...redirectTrail, fullSpecifier], loadContext);
      this.assertAlive();
      return module;
    }

    if (descriptor.namespace !== undefined) {
      return this.createNamespaceModule(fullSpecifier, descriptor.namespace, loadContext);
    }

    if (isModuleSource(descriptor.source)) {
      const rawCompiled = this.compiledBodies.get(descriptor.source);
      if (rawCompiled) this.compiledBodies.delete(descriptor.source);
      const compiledBody = rawCompiled?.instanceKey === loadContext.instanceKey ? rawCompiled : undefined;
      const source = compiledBody ? descriptor.source : this.materializeModuleSource(descriptor.source, loadContext);
      return this.createSourceModule(fullSpecifier, source, loadContext, compiledBody);
    }

    await prepareEsmLexer();
    this.assertAlive();
    const source = this.compileModuleSource(
      this.getModuleCacheKey(fullSpecifier, loadContext),
      descriptor.source,
      fullSpecifier,
      loadContext.instanceKey,
    );
    const compiledBody = this.compiledBodies.get(source);
    if (compiledBody) this.compiledBodies.delete(source);
    return this.createSourceModule(fullSpecifier, source, loadContext, compiledBody);
  }

  private materializeModuleSource(source: ModuleSource, loadContext: ModuleLoadContext): ModuleSource {
    return relocateModuleSourceInstanceKey(source, loadContext.instanceKey);
  }

  private compileModuleSource(
    cacheKey: string,
    source: string,
    importMetaUrl: string,
    instanceKey: string,
  ): ModuleSource {
    const compiled = compileModuleBody({
      source,
      url: importMetaUrl,
      instanceKey,
      globalsBaseSet: this.globalsBaseSet,
      resolveSpecifier: (specifier, referrer) => this.resolveModuleSpecifier(specifier, referrer),
    });
    const excluded = this.excludedNames.get(cacheKey);
    const hasExclusions = excluded !== undefined && excluded.size > 0;
    const destructured = hasExclusions
      ? [
          ...compiled.candidateDestructured.filter((name) => !excluded.has(name)),
          ...compiled.candidateLiveBindings.filter((name) => !excluded.has(name)),
        ]
      : [...compiled.candidateDestructured, ...compiled.candidateLiveBindings];
    const moduleSource: ModuleSource = {
      instanceKey,
      source,
      code: '',
      deps: [...compiled.deps],
      typedDeps: [...compiled.typedDeps],
      destructured,
      importMetaUrl,
    };
    this.compiledBodies.set(moduleSource, compiled);
    return moduleSource;
  }

  private createSourceModule(
    url: string,
    source: ModuleSource,
    loadContext: ModuleLoadContext,
    compiledBody?: CompiledModuleBody,
    isNamespaceBridge = false,
    isInline?: boolean,
  ): Module {
    this.assertAlive();
    const needsProbe = !isNamespaceBridge && this.mayCollide(source);
    const module: Module = {
      cacheKey: this.getModuleCacheKey(url, loadContext),
      url,
      loadContext,
      deps: source.deps,
      source,
      isInline,
      pendingTypedEntries: new Map(),
      resolvedDeps: new Map(),
      moduleUrl: undefined,
      compiledBody,
      probed: !needsProbe,
      isNamespaceBridge,
    };

    this.registerTypedDependencies(module, source.typedDeps, loadContext);
    source.deps.forEach((dep) => void this.ensureModule(dep, [], loadContext));
    return module;
  }

  private createNamespaceModule(url: string, namespace: ModuleNamespace, loadContext: ModuleLoadContext): Module {
    this.assertAlive();
    const token = String(++this.namespaceSeq);
    this.namespaceDescriptors.set(token, namespace);

    const lines = [
      `import { __qk_get_namespace } from ${JSON.stringify(loadContext.runtimeModuleUrl)};`,
      `const __qk_namespace = __qk_get_namespace(${JSON.stringify(token)});`,
      `if (!__qk_namespace) throw new Error(${JSON.stringify(`namespace descriptor ${url} is unavailable`)});`,
    ];
    Object.keys(namespace).forEach((name, index) => {
      if (name === 'default') {
        lines.push('export default __qk_namespace.default;');
      } else if (/^[A-Za-z_$][\w$]*$/.test(name)) {
        lines.push(`export const ${name} = __qk_namespace[${JSON.stringify(name)}];`);
      } else {
        const localName = `__qk_export_${index}`;
        lines.push(
          `const ${localName} = __qk_namespace[${JSON.stringify(name)}];`,
          `export { ${localName} as ${JSON.stringify(name)} };`,
        );
      }
    });
    lines.push(`//# sourceURL=${url}`);

    const code = lines.join('\n');
    const source: ModuleSource = {
      instanceKey: loadContext.instanceKey,
      source: code,
      code,
      deps: [],
      typedDeps: [],
      destructured: [],
      importMetaUrl: url,
    };
    const module = this.createSourceModule(url, source, loadContext, undefined, true);
    module.namespace = namespace;
    return module;
  }

  private registerTypedDependencies(module: Module, typedDeps: string[], loadContext: ModuleLoadContext): void {
    typedDeps.forEach((typedUrl) => {
      // Typed modules bypass the engine fetch pipeline. Native module loading
      // cannot inherit this document task's credentials setting, so this v1
      // passthrough provides neither instance isolation nor graph credentials.
      module.pendingTypedEntries.set(buildSyntheticSpecifier(loadContext.instanceKey, typedUrl), typedUrl);
      if (!this.warnedTypedModule) {
        this.warnedTypedModule = true;
        console.warn(
          `[qiankun] typed module imports (JSON/CSS/WASM, e.g. ${typedUrl}) in app ${this.opts.appName} are loaded natively from their original URL without instance isolation or document-graph credentials (RFC §14)`,
        );
      }
    });
  }

  private fetchModuleSource(url: string, loadContext: ModuleLoadContext): Promise<string> {
    if (isViteClientUrl(url)) return Promise.resolve(viteClientStubSource);
    const preloadKey = this.getModuleCacheKey(url, loadContext);
    const preloaded = this.preloadedSources.get(preloadKey);
    if (preloaded) {
      this.preloadedSources.delete(preloadKey);
      return preloaded;
    }
    return this.fetchModuleSourceDirect(url, loadContext);
  }

  private fetchModuleSourceDirect(url: string, loadContext: ModuleLoadContext): Promise<string> {
    return this.opts
      .fetch(url, loadContext.credentials ? { credentials: loadContext.credentials } : undefined)
      .then((res) => res.text());
  }

  private async collectGraph(module: Module, acc = new Map<string, Module>()): Promise<Map<string, Module>> {
    if (acc.has(module.cacheKey)) return acc;
    acc.set(module.cacheKey, module);
    await Promise.all(
      module.deps.map(async (dep) => {
        const child = await this.ensureModule(dep, [], module.loadContext);
        if (module.moduleUrl === undefined) {
          module.resolvedDeps.set(dep, child);
        }
        if (!acc.has(child.cacheKey)) await this.collectGraph(child, acc);
      }),
    );
    return acc;
  }

  private async probeModules(modules: Iterable<Module>): Promise<void> {
    const candidates = Array.from(modules).filter((module) => module.probePromise !== undefined || !module.probed);
    // A shared module may already be probing for another graph. Every graph must
    // wait for that same probe, including all rebuilds, before publishing its URL.
    await Promise.all(candidates.map((module) => (module.probePromise ??= this.probeModule(module))));
  }

  private mayCollide(source: ModuleSource): boolean {
    if (source.destructured.length === 0) return false;
    const trailingMap = findTrailingSourceMappingUrl(source.source);
    const scanSource = trailingMap ? source.source.slice(0, trailingMap.start) : source.source;
    return hasPossibleTopLevelCollision(scanSource, new Set(source.destructured));
  }

  private async probeModule(module: Module): Promise<void> {
    const runtimeSpecifier = buildSyntheticSpecifier(module.loadContext.instanceKey, runtimeModuleSubpath);
    const probeSpecifier = buildSyntheticSpecifier(module.loadContext.instanceKey, '__probe__');
    const probeSentinelImport = `import ${JSON.stringify(probeSpecifier)};\n`;

    try {
      let currentSource = module.source;
      while (currentSource && currentSource.destructured.length > 0) {
        const baseProbeCode =
          currentSource.code !== ''
            ? currentSource.code.replace(runtimeSpecifier, probeSpecifier)
            : assembleModuleRewrite(
                (module.compiledBody ??= compileModuleBody({
                  source: currentSource.source,
                  url: currentSource.importMetaUrl,
                  instanceKey: module.loadContext.instanceKey,
                  globalsBaseSet: this.globalsBaseSet,
                  resolveSpecifier: (specifier, referrer) => this.resolveModuleSpecifier(specifier, referrer),
                })),
                this.excludedNames.get(module.cacheKey),
                {
                  runtimeSpecifier: probeSpecifier,
                },
              ).code;
        const probeCode = probeSentinelImport + baseProbeCode;
        this.assertAlive();
        const probeUrl = this.track(this.createModuleUrl(probeCode));
        try {
          await this.moduleImporter(probeUrl);
          this.assertAlive();
          break;
        } catch (e) {
          this.assertAlive();
          const collided = extractRedeclaredIdentifier(e);
          if (!collided || !currentSource.destructured.includes(collided)) break;
          const excluded = this.excludedNames.get(module.cacheKey) ?? new Set<string>();
          excluded.add(collided);
          this.excludedNames.set(module.cacheKey, excluded);
          this.rebuildModule(module);
          currentSource = module.source;
        } finally {
          if (this.createdModuleUrls.delete(probeUrl)) {
            this.revokeModuleUrl(probeUrl);
          }
        }
      }

      this.assertAlive();
      module.probed = true;
    } finally {
      module.probePromise = undefined;
    }
  }

  private rebuildModule(module: Module): void {
    this.assertAlive();
    const source = module.source;
    if (!source) return;
    const compiled = (module.compiledBody ??= compileModuleBody({
      source: source.source,
      url: source.importMetaUrl,
      instanceKey: module.loadContext.instanceKey,
      globalsBaseSet: this.globalsBaseSet,
      resolveSpecifier: (specifier, referrer) => this.resolveModuleSpecifier(specifier, referrer),
    }));
    const { code, deps, typedDeps, destructured } = assembleModuleRewrite(
      compiled,
      this.excludedNames.get(module.cacheKey),
    );
    module.deps = deps;
    module.source = {
      instanceKey: module.loadContext.instanceKey,
      source: source.source,
      code,
      deps,
      typedDeps,
      destructured,
      importMetaUrl: source.importMetaUrl,
    };
  }

  private assertModuleUrl(module: Module): string {
    if (module.moduleUrl === undefined) {
      throw new Error(`[qiankun] module ${module.url} has no finalized module URL`);
    }
    return module.moduleUrl;
  }

  private linkAndCreateModuleUrl(module: Module, pendingCycleMappings: Map<string, Module>): void {
    this.assertAlive();
    if (module.moduleUrl !== undefined) return;

    const source = module.source;
    if (!source) {
      throw new Error(`[qiankun] module ${module.url} lost source before finalizing its module URL`);
    }

    if (module.isNamespaceBridge) {
      module.moduleUrl = this.track(this.createModuleUrl(source.code));
      module.source = undefined;
      module.compiledBody = undefined;
      module.resolvedDeps.clear();
      return;
    }

    const resolveDep = (dep: string): string => {
      const child = module.resolvedDeps.get(dep);
      if (child?.moduleUrl !== undefined) {
        return child.moduleUrl;
      }
      const synthetic = buildSyntheticSpecifier(module.loadContext.instanceKey, dep);
      if (child) {
        pendingCycleMappings.set(synthetic, child);
      }
      return synthetic;
    };

    let linkedCode: string;
    if (module.compiledBody) {
      linkedCode = assembleModuleRewrite(module.compiledBody, this.excludedNames.get(module.cacheKey), {
        runtimeSpecifier: module.loadContext.runtimeModuleUrl,
        resolveDep,
      }).code;
    } else if (source.code !== '') {
      linkedCode = linkModuleSourceCode(
        source,
        module.loadContext.instanceKey,
        module.loadContext.runtimeModuleUrl,
        resolveDep,
      );
    } else {
      const compiled = compileModuleBody({
        source: source.source,
        url: source.importMetaUrl,
        instanceKey: module.loadContext.instanceKey,
        globalsBaseSet: this.globalsBaseSet,
        resolveSpecifier: (specifier, referrer) => this.resolveModuleSpecifier(specifier, referrer),
      });
      linkedCode = assembleModuleRewrite(compiled, this.excludedNames.get(module.cacheKey), {
        runtimeSpecifier: module.loadContext.runtimeModuleUrl,
        resolveDep,
      }).code;
    }

    module.moduleUrl = this.track(this.createModuleUrl(linkedCode));
    module.source = undefined;
    module.compiledBody = undefined;
    module.resolvedDeps.clear();
  }

  private async publishGraph(modules: Iterable<Module>): Promise<void> {
    this.assertAlive();
    const moduleList = Array.from(modules);

    const analyzeUnpublished = () => {
      const unpublished = moduleList.filter((m) => m.moduleUrl === undefined);
      const unpublishedSet = new Set(unpublished);
      const sccs = computeStronglyConnectedComponents(unpublished, unpublishedSet);
      let needsImportMap = false;
      for (const scc of sccs) {
        if (isCyclicScc(scc) || scc[0].pendingTypedEntries.size > 0) {
          needsImportMap = true;
          break;
        }
      }
      return { sccs, needsImportMap };
    };

    const initialAnalysis = analyzeUnpublished();
    let sccs = initialAnalysis.sccs;
    if (initialAnalysis.needsImportMap) {
      // Lazy capability check: acyclic graphs with direct-blob linking never inject
      // `<script type="importmap">`, so only graphs needing import-map fallback probe it.
      await assertEsmSupport(undefined, this.opts.cspNonce);
      this.assertAlive();
      sccs = analyzeUnpublished().sccs;
    }

    const importMapEntries: Record<string, string> = {};
    for (const scc of sccs) {
      const pendingCycleMappings = new Map<string, Module>();
      for (const module of scc) {
        this.linkAndCreateModuleUrl(module, pendingCycleMappings);
        module.pendingTypedEntries.forEach((typedUrl, specifier) => {
          importMapEntries[specifier] = typedUrl;
        });
        module.pendingTypedEntries.clear();
      }
      pendingCycleMappings.forEach((child, specifier) => {
        importMapEntries[specifier] = this.assertModuleUrl(child);
      });
    }

    this.flushImportMapEntries(importMapEntries);
  }

  private flushImportMapEntries(entries: Record<string, string>): void {
    this.assertAlive();
    if (keys(entries).length > 0) {
      this.releaseImportMaps.add(injectImportMapEntries(entries, undefined, this.opts.cspNonce));
    }
  }

  private async prepareResolvedModule(
    fullSpecifier: string,
    loadContext: ModuleLoadContext = this.defaultModuleLoadContext,
  ): Promise<Module> {
    this.assertAlive();
    const module = await this.ensureModule(fullSpecifier, [], loadContext);
    this.assertAlive();
    return this.prepareModule(module);
  }

  private async prepareModule(module: Module): Promise<Module> {
    const graph = new Map<string, Module>();
    try {
      await this.collectGraph(module, graph);
      this.assertAlive();
      await this.probeModules(graph.values());
      this.assertAlive();
      await this.publishGraph(graph.values());
      this.assertAlive();
      return module;
    } catch (error) {
      // Clear cached compiled bodies on unprobed siblings so failed graph loads don't retain parsed source maps.
      for (const candidate of graph.values()) {
        if (!candidate.probePromise) candidate.compiledBody = undefined;
      }
      throw error;
    }
  }

  private async executeModule(module: Module): Promise<ModuleNamespace> {
    this.assertAlive();
    if (module.namespace !== undefined) return module.namespace;
    const moduleUrl = this.assertModuleUrl(module);
    try {
      const namespace = await this.moduleImporter(moduleUrl);
      this.assertAlive();
      return namespace;
    } finally {
      if (module.isInline && this.createdModuleUrls.delete(moduleUrl)) {
        this.revokeModuleUrl(moduleUrl);
      }
    }
  }

  private createModuleTaskPromise(script: ModuleScriptInput): Promise<Module> {
    const baseUrl = normalizeBaseUrl(script.baseUrl);
    const loadContext = this.getModuleLoadContext(script.credentials);

    const modulePromise = (async (): Promise<Module> => {
      this.assertAlive();
      let module: Module;
      if (script.url !== undefined) {
        const fullSpecifier = this.resolveModuleSpecifier(script.url, baseUrl);
        module = await this.ensureModule(fullSpecifier, [], loadContext);
        this.assertAlive();
      } else {
        await prepareEsmLexer();
        this.assertAlive();
        const inlineKey = `${baseUrl}#qiankun-inline-module-${this.inlineModuleSeq++}`;
        const cacheKey = this.getModuleCacheKey(inlineKey, loadContext);
        const source = this.compileModuleSource(cacheKey, script.code, baseUrl, loadContext.instanceKey);
        const compiledBody = this.compiledBodies.get(source);
        if (compiledBody) this.compiledBodies.delete(source);
        module = this.createSourceModule(inlineKey, source, loadContext, compiledBody, false, true);
      }
      try {
        return await this.prepareModule(module);
      } catch (error) {
        if (module.isInline && module.moduleUrl && this.createdModuleUrls.delete(module.moduleUrl)) {
          this.revokeModuleUrl(module.moduleUrl);
        }
        throw error;
      }
    })();
    modulePromise.catch(noop);
    return modulePromise;
  }

  private invokeModuleHook(hookName: 'onLoad' | 'onError', taskUrl: string | undefined, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      console.error(
        `[qiankun] ESM module script ${taskUrl ?? '(inline)'} ${hookName} hook of app ${this.opts.appName} threw`,
        e,
      );
    }
  }

  private async executeModuleScripts(entryDeferred: Deferred<ModuleNamespace | undefined>): Promise<void> {
    // Drain document module tasks immediately so onLoad/onError closures do not pin detached <qiankun-head> after sealing.
    const tasks = this.moduleScriptTasks.splice(0);
    const explicitEntry = tasks.find((task) => task.explicitEntry);
    const executed: ModuleNamespace[] = [];
    let capabilityError: unknown;

    for (const task of tasks) {
      let module: Module;
      try {
        module = await task.modulePromise;
        this.assertAlive();
      } catch (e) {
        if (this.disposed) throw e;
        const { onError } = task;
        if (onError) this.invokeModuleHook('onError', task.url, () => onError(e));
        if (task === explicitEntry && !entryDeferred.isSettled()) {
          entryDeferred.reject(e);
        } else {
          if (isCapabilityError(e) && capabilityError === undefined) {
            capabilityError = e;
          }
          console.error(
            `[qiankun] ESM module script ${task.url ?? '(inline)'} of app ${this.opts.appName} failed to execute`,
            e,
          );
        }
        continue;
      }

      let namespace: ModuleNamespace;
      try {
        namespace = await this.executeModule(module);
        this.assertAlive();
      } catch (e) {
        if (this.disposed) throw e;
        // Per HTML spec, module parse/instantiation errors fire 'error'; runtime throws / TLA rejections fire 'load'.
        // Native import() merges link/parse/eval into one rejection, so SyntaxError is the closest available heuristic
        // (runtime SyntaxError like JSON.parse() or failed native typed imports may deviate).
        if (e instanceof SyntaxError) {
          const { onError } = task;
          if (onError) this.invokeModuleHook('onError', task.url, () => onError(e));
        } else {
          const { onLoad } = task;
          if (onLoad) this.invokeModuleHook('onLoad', task.url, onLoad);
        }
        if (task === explicitEntry && !entryDeferred.isSettled()) {
          entryDeferred.reject(e);
        } else {
          console.error(
            `[qiankun] ESM module script ${task.url ?? '(inline)'} of app ${this.opts.appName} failed to execute`,
            e,
          );
        }
        continue;
      }

      executed.push(namespace);
      if (task === explicitEntry && !entryDeferred.isSettled()) {
        entryDeferred.resolve(namespace);
      }
      const { onLoad } = task;
      if (onLoad) this.invokeModuleHook('onLoad', task.url, onLoad);
    }

    if (!explicitEntry && !entryDeferred.isSettled()) {
      this.assertAlive();
      const { isLifecycleNamespace } = this.opts;
      const lifecyclePicked = isLifecycleNamespace ? executed.find((ns) => isLifecycleNamespace(ns)) : undefined;
      if (lifecyclePicked) {
        entryDeferred.resolve(lifecyclePicked);
      } else if (capabilityError !== undefined) {
        entryDeferred.reject(capabilityError);
      } else {
        entryDeferred.resolve(executed[executed.length - 1]);
      }
    }
  }

  private async importFrom(
    specifier: string,
    referrer: string,
    loadContext: ModuleLoadContext = this.defaultModuleLoadContext,
  ): Promise<ModuleNamespace> {
    const fullSpecifier = this.resolveModuleSpecifier(specifier, referrer);
    const module = await this.prepareResolvedModule(fullSpecifier, loadContext);
    this.assertAlive();
    return this.executeModule(module);
  }

  private readonly dynamicImport = async (
    credentialsKey: string,
    specifier: unknown,
    ...args: unknown[]
  ): Promise<ModuleNamespace> => {
    this.assertAlive();
    const loadContext = this.moduleLoadContexts.get(credentialsKey as ModuleCredentialsKey);
    if (!loadContext) {
      throw new QiankunError(
        `unknown module credentials context ${credentialsKey} in app ${this.opts.appName}`,
        'module-context-missing',
      );
    }
    const spec = String(specifier);
    const baseUrl = typeof args[args.length - 1] === 'string' ? (args[args.length - 1] as string) : this.entryBaseUrl;
    return this.importFrom(spec, baseUrl, loadContext);
  };
}
