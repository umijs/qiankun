/**
 * @author Kuitos
 * @since 2019-04-11
 */
import { nativeDocument, nativeGlobal, qiankunHeadTagName } from '../../consts';
import { getDefaultIsolationPlugins } from '../../patchers';
import type { Free, IsolationPlugin, IsolationPluginContext, Rebuild } from '../../patchers/types';
import {
  disposeCompartmentAssets,
  QiankunError,
  transpileAssets,
  type ImportHook,
  type Modules,
  type NodeTransformer,
  type ResolveHook,
  type StyleIsolationOpts,
} from '@qiankunjs/shared';
import type { CompartmentGlobals, CompartmentOptions } from '../compartment';
import { markNodeForNativePassthrough } from '../nativePassthrough';
import { StandardSandbox } from './StandardSandbox';
import { createStyleIsolationOpts, ensureSandboxContainerHead, prepareSandboxContainerName } from './container';
import type { Sandbox } from './types';

export type { Sandbox };
export { StandardSandbox } from './StandardSandbox';
export { prepareSandboxContainer, type SandboxContainerPreparation } from './container';

export interface CreateSandboxOptions {
  /** Providing a container enables DOM containment and dynamic asset interception. */
  container?: HTMLElement | (() => HTMLElement);
  /**
   * Whether the sandbox provisions a virtual `<qiankun-head>` in the container at mount time when
   * none exists. Defaults to true — a standalone embedder mounts on a plain container and the
   * sandbox must self-provision the head its document contract relies on. Orchestrators whose
   * entry pipeline materializes the head from the entry HTML (qiankun's streaming loader rewrites
   * `<head>` to `<qiankun-head>` in-stream) pass false: the entry decides whether a head exists,
   * and the sandbox must not mutate container structure it does not own.
   */
  provisionContainerHead?: boolean;
  /** The host context that incubates this sandbox (see the ShadowRealm proposal's "incubator realm"). */
  incubatorContext?: WindowProxy;
  globals?: CompartmentGlobals;
  modules?: Modules;
  resolveHook?: ResolveHook;
  importHook?: ImportHook;
  loadHook?: ImportHook;
  plugins?: readonly IsolationPlugin[];
  /**
   * Enable runtime CSS isolation via @scope wrapping: all sandboxed styles are scoped to the
   * container. Dynamically injected styles ride on the sandbox's DOM interception, which is
   * why style isolation requires a configured container.
   */
  styleIsolation?: boolean;
  /**
   * Optional CSP nonce applied to inline `<script type="importmap">` elements and
   * capability probe scripts when an ESM module graph requires dynamic import maps.
   */
  cspNonce?: string;
  /**
   * Fetch for dynamic assets (classic scripts, styles, stylesheet links). Module sources also use
   * it unless `compartmentOptions.moduleHost.fetch` is provided. Defaults to the native fetch.
   */
  fetch?: typeof window.fetch;
  /**
   * Base URL for dynamic assets and inline style updates. Defaults to the current document base URI.
   * A custom nodeTransformer must use the same base when resolving relative asset URLs.
   */
  assetBaseURI?: string;
  nodeTransformer?: NodeTransformer;
  /**
   * Lower-level Compartment host configuration. Promoted top-level options take precedence
   * when the same field is supplied in both places. The one exception is `moduleHost.fetch`:
   * it is the more specific, module-source-only transport, so it wins over the top-level
   * `fetch` when loading module sources, while dynamic assets keep using the top-level `fetch`.
   */
  compartmentOptions?: Omit<CompartmentOptions, 'globals' | 'incubatorContext' | 'name'>;
}

export interface SandboxController {
  instance: Sandbox;
  /**
   * The fully configured transformer for nodes an owner pipeline feeds into this sandbox — the
   * entry loader's streaming walk, or an embedder preparing a node itself. Its output is final
   * pipeline product: it is marked for native passthrough, so the sandbox's patched mount points
   * insert it untouched instead of routing it through the dynamic transpilation pipeline again.
   */
  nodeTransformer: NodeTransformer;
  styleIsolation?: StyleIsolationOpts;
  mount(container?: HTMLElement): Promise<void>;
  unmount(): Promise<void>;
  pause(): void;
  resume(): void;
  dispose(): Promise<void>;
}

interface CapturedError {
  value: unknown;
}

function normalizeModuleHook(importHook?: ImportHook, loadHook?: ImportHook): ImportHook | undefined {
  if (importHook && loadHook && importHook !== loadHook) {
    throw new QiankunError(
      'importHook and loadHook must reference the same hook when both are provided',
      'module-hooks-conflict',
    );
  }
  return importHook ?? loadHook;
}

/**
 * Teardown — Free callbacks and terminal dispose hooks alike — runs in reverse installation order:
 * a plugin may rely on views owned by plugins installed before it (user plugins on the built-in
 * document view), so those must outlive it. The rebuilds come back in installation order, which
 * is the order a remount replays them in.
 */
function releaseSideEffects(frees: readonly Free[]): {
  rebuilds: Rebuild[];
  error?: CapturedError;
} {
  const rebuilds: Rebuild[] = [];
  let firstError: CapturedError | undefined;

  frees
    .slice()
    .reverse()
    .forEach((free) => {
      try {
        rebuilds.unshift(free());
      } catch (error) {
        firstError ??= { value: error };
      }
    });

  return { rebuilds, error: firstError };
}

function disposePlugins(
  plugins: readonly IsolationPlugin[],
  context: IsolationPluginContext,
): CapturedError | undefined {
  let firstError: CapturedError | undefined;
  plugins
    .slice()
    .reverse()
    .forEach((plugin) => {
      try {
        plugin.dispose?.(context);
      } catch (error) {
        firstError ??= { value: error };
      }
    });
  return firstError;
}

function pausePlugins(plugins: readonly IsolationPlugin[], context: IsolationPluginContext): CapturedError | undefined {
  let firstError: CapturedError | undefined;
  plugins
    .slice()
    .reverse()
    .forEach((plugin) => {
      try {
        plugin.pause?.(context);
      } catch (error) {
        firstError ??= { value: error };
      }
    });
  return firstError;
}

function resumePlugins(
  plugins: readonly IsolationPlugin[],
  context: IsolationPluginContext,
): CapturedError | undefined {
  let firstError: CapturedError | undefined;
  plugins.forEach((plugin) => {
    try {
      plugin.resume?.(context);
    } catch (error) {
      firstError ??= { value: error };
    }
  });
  return firstError;
}

/**
 * The controller handed this compartment to the asset transpilers as their owner key, so it — not
 * the Compartment — signals that owner terminal before the Compartment releases its own resources.
 */
function disposeCompartment(sandbox: Sandbox): CapturedError | undefined {
  let firstError: CapturedError | undefined;
  try {
    disposeCompartmentAssets(sandbox);
  } catch (error) {
    firstError = { value: error };
  }
  try {
    sandbox.dispose();
  } catch (error) {
    firstError ??= { value: error };
  }
  return firstError;
}

const sandboxDisposedError = (appName: string): QiankunError =>
  new QiankunError(`Sandbox container for ${appName} has been disposed`, 'compartment-disposed');

/**
 * A retained public handle must not retain the private controller's configuration closures. It
 * forgets the private controller before disposing of it, so every later call ends here and the
 * private one only has to guard operations that were already in flight.
 */
class TerminalSandboxController implements SandboxController {
  readonly instance: Sandbox;

  readonly styleIsolation: StyleIsolationOpts | undefined;

  private controller: SandboxController | undefined;

  private disposal: Promise<void> | undefined;

  constructor(controller: SandboxController) {
    this.instance = controller.instance;
    this.styleIsolation = controller.styleIsolation;
    this.controller = controller;
  }

  readonly nodeTransformer: NodeTransformer = (node, opts) => {
    if (!this.controller) throw sandboxDisposedError(this.instance.name);
    return this.controller.nodeTransformer(node, opts);
  };

  readonly mount = (container?: HTMLElement): Promise<void> => {
    return this.controller?.mount(container) ?? Promise.reject(sandboxDisposedError(this.instance.name));
  };

  readonly unmount = (): Promise<void> => {
    return this.controller?.unmount() ?? Promise.resolve();
  };

  readonly pause = (): void => {
    this.controller?.pause();
  };

  readonly resume = (): void => {
    this.controller?.resume();
  };

  readonly dispose = (): Promise<void> => {
    if (this.disposal) return this.disposal;
    const controller = this.controller;
    if (!controller) return Promise.resolve();
    this.controller = undefined;
    this.disposal = controller.dispose().finally(() => {
      this.disposal = undefined;
    });
    return this.disposal;
  };
}

async function rebuildSideEffects(
  rebuilds: Rebuild[],
  container: HTMLElement | undefined,
  afterEach?: () => void,
): Promise<void> {
  while (rebuilds.length) {
    await rebuilds[0](container);
    rebuilds.shift();
    afterEach?.();
  }
}

/** Create a lifecycle controller around the standard browser sandbox preset. */
export function createSandbox(appName: string, opts: CreateSandboxOptions = {}): SandboxController {
  return new TerminalSandboxController(createSandboxController(appName, opts));
}

function createSandboxController(appName: string, opts: CreateSandboxOptions): SandboxController {
  const {
    assetBaseURI,
    compartmentOptions = {},
    container: containerOption,
    cspNonce = compartmentOptions.moduleHost?.cspNonce,
    fetch: configuredFetch,
    globals = {},
    importHook: topLevelImportHook,
    incubatorContext = nativeGlobal,
    loadHook: topLevelLoadHook,
    modules = compartmentOptions.modules,
    nodeTransformer: configuredNodeTransformer,
    plugins = [],
    provisionContainerHead = true,
    resolveHook = compartmentOptions.resolveHook,
    styleIsolation: styleIsolationEnabled = false,
  } = opts;
  const hasContainer = containerOption !== undefined;
  if (styleIsolationEnabled && !hasContainer) {
    throw new QiankunError(
      `Sandbox ${appName} requires a container when style isolation is enabled`,
      'container-required',
    );
  }

  const hasTopLevelModuleHook = topLevelImportHook !== undefined || topLevelLoadHook !== undefined;
  const moduleHook = normalizeModuleHook(
    hasTopLevelModuleHook ? topLevelImportHook : compartmentOptions.importHook,
    hasTopLevelModuleHook ? topLevelLoadHook : compartmentOptions.loadHook,
  );
  const fetch = configuredFetch ?? nativeGlobal.fetch.bind(nativeGlobal);
  const styleIsolation = styleIsolationEnabled ? createStyleIsolationOpts(appName) : undefined;
  const containerNameCleanups = new Map<HTMLElement, () => void>();
  const containerHeadCleanups = new Map<HTMLElement, Array<() => void>>();
  let mountedContainer: HTMLElement | undefined;
  const getConfiguredContainer = (): HTMLElement | undefined => {
    if (mountedContainer) return mountedContainer;
    if (typeof containerOption === 'function') return containerOption();
    return containerOption;
  };
  const prepareContainerName = (container: HTMLElement): void => {
    if (!containerNameCleanups.has(container)) {
      containerNameCleanups.set(container, prepareSandboxContainerName(container, appName));
    } else {
      container.dataset.name = appName;
    }
  };
  const prepareContainerForMount = (container: HTMLElement): void => {
    prepareContainerName(container);
    if (provisionContainerHead && !container.querySelector(qiankunHeadTagName)) {
      const { cleanup } = ensureSandboxContainerHead(container);
      const cleanups = containerHeadCleanups.get(container) ?? [];
      cleanups.push(cleanup);
      containerHeadCleanups.set(container, cleanups);
    }
  };
  const cleanupPreparedContainers = (): void => {
    containerHeadCleanups.forEach((cleanups) => {
      cleanups
        .slice()
        .reverse()
        .forEach((cleanup) => cleanup());
    });
    containerHeadCleanups.clear();
    containerNameCleanups.forEach((cleanup) => cleanup());
    containerNameCleanups.clear();
  };

  const initialContainer = getConfiguredContainer();
  if (initialContainer) prepareContainerName(initialContainer);

  const standardSandboxOptions = {
    ...compartmentOptions,
    importHook: moduleHook,
    loadHook: moduleHook,
    modules,
    resolveHook,
    moduleHost: {
      ...compartmentOptions.moduleHost,
      cspNonce,
      fetch: compartmentOptions.moduleHost?.fetch ?? fetch,
    },
  };

  const sandbox = new StandardSandbox(appName, globals, incubatorContext, standardSandboxOptions);

  const classicScriptTransformer = (source: string, sourceURL?: string) =>
    sandbox.transformClassicScript(source, sourceURL);
  const getAssetBaseURI = () => assetBaseURI ?? nativeDocument.baseURI;
  const baseNodeTransformer: NodeTransformer =
    configuredNodeTransformer ?? ((node, transformerOpts) => transpileAssets(node, getAssetBaseURI(), transformerOpts));
  const transformNode: NodeTransformer = (node, transformerOpts) => {
    // The JS-only preset owns no container contract, even when a mount received one.
    const container = hasContainer ? getConfiguredContainer() : undefined;
    if (container) prepareContainerName(container);
    return baseNodeTransformer(node, {
      ...transformerOpts,
      classicScriptTransformer,
      compartment: sandbox,
      fetch,
      styleIsolation,
    });
  };
  /*
   * Two views of one transformer, distinguished by call-site identity instead of caller-passed
   * flags. The pipeline variant is the controller's public transformer: whoever runs a node
   * through it (the entry loader's streaming walk, an embedder preparing a node itself) holds
   * finished pipeline output, so it is stamped for native passthrough and the patched mount
   * points let it through untouched. The dynamic-append patcher gets the bare variant through
   * the plugin config: its output must NOT carry the mark, or an app re-inserting an already
   * transpiled node would skip the ledger bookkeeping that remounts replay.
   */
  const pipelineNodeTransformer: NodeTransformer = (node, transformerOpts) => {
    const transformedNode = transformNode(node, transformerOpts);
    markNodeForNativePassthrough(transformedNode);
    return transformedNode;
  };
  const pluginContext: IsolationPluginContext = {
    compartment: sandbox,
    appName,
    getContainer: getConfiguredContainer,
    config: {
      fetch,
      nodeTransformer: transformNode,
      getAssetBaseURI,
      styleIsolation,
    },
  };
  const isolationPlugins = [...getDefaultIsolationPlugins(hasContainer), ...plugins];

  // Bootstrap plugins are installed before loadEntry starts evaluating application scripts.
  const bootstrappingFrees: Free[] = [];
  try {
    isolationPlugins.forEach((plugin) => {
      if (plugin.bootstrap) {
        bootstrappingFrees.push(plugin.bootstrap(pluginContext));
      }
    });
  } catch (error) {
    releaseSideEffects(bootstrappingFrees);
    disposePlugins(isolationPlugins, pluginContext);
    sandbox.inactive();
    // Cleanup failures are dropped to preserve the bootstrap failure while still restoring the container protocol.
    disposeCompartment(sandbox);
    cleanupPreparedContainers();
    throw error;
  }

  // mounting frees are one-off and should be re-init at every mounting time
  let mountingFrees: Free[] = [];
  let bootstrappingRebuilds: Rebuild[] = [];
  let mountingRebuilds: Rebuild[] = [];
  let bootstrappingEffectsActive = bootstrappingFrees.length > 0;
  let mountingEffectsActive = false;
  let mounted = false;
  let paused = false;
  let disposed = false;
  let mountingPromise: Promise<void> | undefined;
  let unmountingPromise: Promise<void> | undefined;

  // Only operations already in flight can observe the flag; see TerminalSandboxController.
  const assertNotDisposed = () => {
    if (disposed) throw sandboxDisposedError(appName);
  };

  /** Runs once: the public controller forgets this one before calling it. */
  const dispose = async (): Promise<void> => {
    disposed = true;

    // A mount hook can install effects before its promise yields the matching Free.
    // Wait for that operation to observe `disposed`, roll back its local frees, and
    // only then perform the terminal owner cleanup.
    try {
      await mountingPromise;
    } catch {
      // The mount caller retains its own failure; disposal still has to finish.
    }
    try {
      await unmountingPromise;
    } catch {
      // The unmount caller retains its own failure; disposal still has to finish.
    }

    // Mount-phase effects were installed after the bootstrap ones, so they go first.
    paused = false;
    const mountingRelease = mountingEffectsActive
      ? releaseSideEffects(mountingFrees)
      : { rebuilds: [], error: undefined };
    const bootstrappingRelease = bootstrappingEffectsActive
      ? releaseSideEffects(bootstrappingFrees)
      : { rebuilds: [], error: undefined };

    bootstrappingEffectsActive = false;
    mountingEffectsActive = false;
    bootstrappingRebuilds = [];
    mountingRebuilds = [];
    bootstrappingFrees.length = 0;
    mountingFrees = [];

    const pluginError = disposePlugins(isolationPlugins, pluginContext);
    sandbox.inactive();
    const compartmentError = disposeCompartment(sandbox);
    cleanupPreparedContainers();
    mountedContainer = undefined;
    mounted = false;
    const firstError = mountingRelease.error ?? bootstrappingRelease.error ?? pluginError ?? compartmentError;
    if (firstError) {
      throw firstError.value;
    }
  };

  const mount = async (container: HTMLElement | undefined): Promise<void> => {
    if (hasContainer && container) prepareContainerForMount(container);
    /* ------------------------------------------ 因为有上下文依赖（window），以下代码执行顺序不能变 ------------------------------------------ */

    /* ------------------------------------------ 1. 启动/恢复 沙箱------------------------------------------ */
    sandbox.active();
    const installedMountingFrees: Free[] = [];

    try {
      // must rebuild the side effects which added at bootstrapping firstly to recovery to nature state
      if (bootstrappingRebuilds.length > 0) {
        bootstrappingEffectsActive = true;
        await rebuildSideEffects(bootstrappingRebuilds, container, assertNotDisposed);
      }

      /* ------------------------------------------ 2. 开启全局变量补丁 ------------------------------------------*/
      // render 沙箱启动时开始劫持各类全局监听，尽量不要在应用初始化阶段有 事件监听/定时器 等副作用
      for (const plugin of isolationPlugins) {
        if (plugin.mount) {
          // The hook may have installed effects before resolving. Record its Free
          // before checking the terminal flag so the catch path can always undo them.
          installedMountingFrees.push(await plugin.mount(pluginContext));
          assertNotDisposed();
        }
      }

      /* ------------------------------------------ 3. 重置一些初始化时的副作用 ------------------------------------*/
      // 存在 rebuilds 则表明有些副作用需要重建
      await rebuildSideEffects(mountingRebuilds, container, assertNotDisposed);
      assertNotDisposed();
      mountingFrees = installedMountingFrees;
      mountingEffectsActive = mountingFrees.length > 0;
    } catch (error) {
      // When a rebuild in the middle of the list throws, the release below still frees
      // ALL bootstrap frees, including those whose effects were not rebuilt yet. This
      // relies on the Free contract: a Free must be safe to call (as a no-op) while its
      // effect is not currently installed, deriving what to undo from live state.
      const mountingRelease = releaseSideEffects(installedMountingFrees);
      const bootstrappingRelease = bootstrappingEffectsActive
        ? releaseSideEffects(bootstrappingFrees)
        : { rebuilds: [], error: undefined };
      bootstrappingRebuilds = bootstrappingRelease.rebuilds;
      mountingRebuilds = mountingRelease.rebuilds;
      mountingFrees = [];
      bootstrappingEffectsActive = false;
      mountingEffectsActive = false;
      sandbox.inactive();
      throw error;
    }
  };

  const unmount = async (): Promise<void> => {
    try {
      await mountingPromise;
    } catch {
      // A failed mount already rolled back every effect it managed to install.
    }
    // `dispose()` can flip this flag while the mount promise above is pending.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (disposed) return;

    paused = false;
    // record the rebuilds of window side effects (event listeners or timers)
    // note that the frees of mounting phase are one-off as it will be re-init at next mounting
    // Only overwrite the captured rebuilds when this call actually released live effects.
    // With inactive effects (a repeated unmount, or an unmount after a failed mount that
    // already rolled back), the rebuilds captured earlier must survive for the next mount.
    const mountingRelease = mountingEffectsActive ? releaseSideEffects(mountingFrees) : undefined;
    const bootstrappingRelease = bootstrappingEffectsActive ? releaseSideEffects(bootstrappingFrees) : undefined;

    if (bootstrappingRelease) {
      bootstrappingRebuilds = bootstrappingRelease.rebuilds;
      bootstrappingEffectsActive = false;
    }
    if (mountingRelease) {
      mountingRebuilds = mountingRelease.rebuilds;
      mountingFrees = [];
      mountingEffectsActive = false;
    }

    sandbox.inactive();
    mountedContainer = undefined;
    mounted = false;

    const firstError = mountingRelease?.error ?? bootstrappingRelease?.error;
    if (firstError) {
      throw firstError.value;
    }
  };

  return {
    instance: sandbox,
    nodeTransformer: pipelineNodeTransformer,
    styleIsolation,

    /** Permanently release plugin side effects and the underlying Compartment. */
    dispose,

    /**
     * 沙箱被 mount
     * 可能是从 bootstrap 状态进入的 mount
     * 也可能是从 unmount 之后再次唤醒进入 mount
     */
    mount(container?: HTMLElement) {
      const conflict = mountingPromise
        ? 'is already mounting'
        : unmountingPromise
          ? 'is currently unmounting'
          : mounted
            ? 'is already mounted'
            : undefined;
      if (conflict) {
        return Promise.reject(
          new QiankunError(`Sandbox container for ${appName} ${conflict}`, 'sandbox-mount-conflict'),
        );
      }

      mountedContainer = container ?? getConfiguredContainer();
      const trackedMount = mount(mountedContainer)
        .then(() => {
          mounted = true;
        })
        .catch((error: unknown) => {
          mountedContainer = undefined;
          mounted = false;
          throw error;
        })
        .finally(() => {
          if (mountingPromise === trackedMount) mountingPromise = undefined;
        });
      mountingPromise = trackedMount;
      return trackedMount;
    },

    /**
     * 恢复 global 状态，使其能回到应用加载之前的状态
     */
    unmount() {
      if (unmountingPromise) return unmountingPromise;

      const trackedUnmount = unmount().finally(() => {
        if (unmountingPromise === trackedUnmount) unmountingPromise = undefined;
      });
      unmountingPromise = trackedUnmount;
      return trackedUnmount;
    },

    pause() {
      if (disposed || !mounted || paused || mountingPromise || unmountingPromise) return;
      paused = true;
      const error = pausePlugins(isolationPlugins, pluginContext);
      if (error) throw error.value;
    },

    resume() {
      if (disposed || !mounted || !paused || mountingPromise || unmountingPromise) return;
      paused = false;
      const error = resumePlugins(isolationPlugins, pluginContext);
      if (error) throw error.value;
    },
  };
}
