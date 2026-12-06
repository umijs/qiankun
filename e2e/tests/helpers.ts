import type { Page } from '@playwright/test';

/**
 * The ESM sandbox rewrites module specifiers through dynamically injected import maps,
 * which Firefox does not support yet (multiple/dynamic import maps; the es-module-shims
 * fallback path is a known-open item of the ESM sandbox RFC). Tests that mount the
 * sub-esm fixture carry this as a test.fail() annotation on Firefox.
 */
export const FIREFOX_ESM_LIMITATION =
  'ESM sandbox needs dynamic import maps, unsupported in Firefox (RFC known limitation)';

export type E2EWindow = Window & {
  __E2E__: {
    createStyleSandbox(assetBaseURI?: string): Promise<void>;
    disposeStyleSandbox(): Promise<void>;
    load(
      name: string,
      configuration?: Record<string, unknown>,
      key?: string,
      props?: Record<string, unknown>,
      containerKey?: string,
    ): Promise<string>;
    loadWithStoragePlugin(prefix: string, key: string, value: string): Promise<string>;
    loadWithOpenEntryStream(key: string, containerKey: string): Promise<string>;
    closeEntryStream(key: string): void;
    loadWithPrecompiledHook(key: string): Promise<string>;
    loadWithDuplicateSharedCopy(name: string, key: string): Promise<string>;
    hookMetrics(key: string): { hookCalls: number; moduleFetches: number } | undefined;
    loadDetached(name: string, key?: string, containerKey?: string, props?: Record<string, unknown>): string;
    settle(key: string): Promise<string>;
    mountOutcome(key: string): Promise<{
      status: string;
      error?: string;
      timeoutError?: { appName: string; loadTimeout: number; elapsed: number };
    }>;
    remount(key: string): Promise<string>;
    unload(key: string): Promise<string>;
    unloadNamed(name: string): Promise<void>;
    loadWithNetworkEntryStream(
      key: string,
      containerKey: string,
      configuration?: Record<string, unknown>,
    ): Promise<string>;
    loadNetworkEntryDetached(key: string, containerKey: string, configuration?: Record<string, unknown>): void;
    unmount(key: string): Promise<string>;
    swapContainer(name: string, key: string, nextKey: string): Promise<string>;
    resetContainer(key: string): void;
    status(key: string): string | undefined;
    liveCompartments(): number;
  };
};

export async function loadApp(
  page: Page,
  name: string,
  configuration?: Record<string, unknown>,
  key = name,
  props?: Record<string, unknown>,
  containerKey = key,
): Promise<string> {
  return page.evaluate(
    ([appName, config, instanceKey, appProps, appContainerKey]) =>
      (window as unknown as E2EWindow).__E2E__.load(
        appName as string,
        config as Record<string, unknown> | undefined,
        instanceKey as string,
        appProps as Record<string, unknown> | undefined,
        appContainerKey as string,
      ),
    [name, configuration, key, props, containerKey] as const,
  );
}

/** Load an app that is expected to fail; resolves with the rejection message. */
export async function loadAppExpectError(
  page: Page,
  name: string,
  configuration?: Record<string, unknown>,
  key = name,
  props?: Record<string, unknown>,
): Promise<string> {
  // two-handler then: a try/catch would swallow the "unexpectedly succeeded" throw itself
  return loadApp(page, name, configuration, key, props).then(
    (status) => {
      throw new Error(`expected load of ${name} to fail but it resolved with status ${status}`);
    },
    (error: Error) => error.message,
  );
}

export async function unmountApp(page: Page, key: string): Promise<string> {
  return page.evaluate((instanceKey) => (window as unknown as E2EWindow).__E2E__.unmount(instanceKey), key);
}

export async function loadAppWithStoragePlugin(
  page: Page,
  prefix: string,
  key: string,
  value: string,
): Promise<string> {
  return page.evaluate(
    ([storagePrefix, instanceKey, storedValue]) =>
      (window as unknown as E2EWindow).__E2E__.loadWithStoragePlugin(storagePrefix, instanceKey, storedValue),
    [prefix, key, value] as const,
  );
}

export async function loadAppWithPrecompiledHook(page: Page, key: string): Promise<string> {
  return page.evaluate(
    (instanceKey) => (window as unknown as E2EWindow).__E2E__.loadWithPrecompiledHook(instanceKey),
    key,
  );
}

export async function loadAppWithDuplicateSharedCopy(page: Page, name: string, key = name): Promise<string> {
  return page.evaluate(
    ([appName, instanceKey]) =>
      (window as unknown as E2EWindow).__E2E__.loadWithDuplicateSharedCopy(appName, instanceKey),
    [name, key] as const,
  );
}

export async function readHookMetrics(
  page: Page,
  key: string,
): Promise<{ hookCalls: number; moduleFetches: number } | undefined> {
  return page.evaluate((instanceKey) => (window as unknown as E2EWindow).__E2E__.hookMetrics(instanceKey), key);
}

/** Drop and recreate the app container, the keyed re-render pattern main apps use on retry. */
/** Unmount `key` without waiting and load `name` into `nextKey`'s container right away. */
export async function swapContainer(page: Page, name: string, key: string, nextKey: string): Promise<string> {
  return page.evaluate(
    ([appName, instanceKey, nextInstanceKey]) =>
      (window as unknown as E2EWindow).__E2E__.swapContainer(appName, instanceKey, nextInstanceKey),
    [name, key, nextKey] as const,
  );
}

export async function resetContainer(page: Page, key: string): Promise<void> {
  await page.evaluate((instanceKey) => (window as unknown as E2EWindow).__E2E__.resetContainer(instanceKey), key);
}

export async function readMainRealmGlobal(page: Page, prop: string): Promise<unknown> {
  return page.evaluate((p) => (window as unknown as Record<string, unknown>)[p], prop);
}

export async function countLiveCompartments(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as E2EWindow).__E2E__.liveCompartments());
}

export async function remountApp(page: Page, key: string): Promise<string> {
  return page.evaluate((key) => (window as E2EWindow).__E2E__.remount(key), key);
}
