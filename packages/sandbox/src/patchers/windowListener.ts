/**
 * @author Kuitos
 * @since 2019-04-11
 */
import { type Free } from './types';

const rawAddEventListener = window.addEventListener.bind(window);
const rawRemoveEventListener = window.removeEventListener.bind(window);

type ListenerMapObject = {
  listener: EventListenerOrEventListenerObject;
  capture: boolean;
  options: AddEventListenerOptions;
  rawListener: EventListenerOrEventListenerObject;
  cleanupAbort?: () => void;
};

export type WindowListenerController = {
  activate: () => void;
  flush: () => void;
  dispose: () => void;
};

const normalizeOptions = (
  rawOptions?: boolean | AddEventListenerOptions | null,
): { capture: boolean; options: AddEventListenerOptions } => {
  if (typeof rawOptions === 'object' && rawOptions !== null) {
    // Clone to isolate against caller mutation and keep native passive default semantics intact.
    const capture = Boolean(rawOptions.capture);
    const options: AddEventListenerOptions = { ...rawOptions, capture };
    return { capture, options };
  }
  const capture = Boolean(rawOptions);
  return { capture, options: { capture } };
};

const findListenerIndex = (
  listeners: ListenerMapObject[],
  rawListener: EventListenerOrEventListenerObject,
  capture: boolean,
): number => listeners.findIndex((item) => item.rawListener === rawListener && item.capture === capture);

const invokeListener = (listener: EventListenerOrEventListenerObject, event: Event): void => {
  if (typeof listener === 'function') {
    listener.call(window, event);
  } else {
    listener.handleEvent(event);
  }
};

const removeCacheListener = (
  listenerMap: Map<string, ListenerMapObject[]>,
  type: string,
  rawListener: EventListenerOrEventListenerObject,
  rawOptions?: boolean | AddEventListenerOptions,
): { listener: EventListenerOrEventListenerObject; capture: boolean } => {
  const { capture } = normalizeOptions(rawOptions);
  const cachedTypeListeners = listenerMap.get(type);

  if (cachedTypeListeners) {
    const findIndex = findListenerIndex(cachedTypeListeners, rawListener, capture);
    if (findIndex > -1) {
      const [removed] = cachedTypeListeners.splice(findIndex, 1);
      if (cachedTypeListeners.length === 0) {
        listenerMap.delete(type);
      }
      removed.cleanupAbort?.();
      return { listener: removed.listener, capture: removed.capture };
    }
  }

  return { listener: rawListener, capture };
};

const addCacheListener = (
  listenerMap: Map<string, ListenerMapObject[]>,
  type: string,
  rawListener: EventListenerOrEventListenerObject,
  rawOptions?: boolean | AddEventListenerOptions,
): ListenerMapObject | undefined => {
  const { capture, options } = normalizeOptions(rawOptions);
  if (options.signal?.aborted) return undefined;

  const cachedTypeListeners = listenerMap.get(type) || [];
  const findIndex = findListenerIndex(cachedTypeListeners, rawListener, capture);
  // avoid duplicated listener in the listener list
  if (findIndex > -1) return undefined;

  let listener: EventListenerOrEventListenerObject = rawListener;
  const cacheListener: ListenerMapObject = { listener, capture, options, rawListener };

  if (options.once) {
    listener = (event: Event) => {
      // Remove from ledger BEFORE invoking user code so throwing or re-subscribing inside the callback works cleanly.
      removeCacheListener(listenerMap, type, rawListener, capture);
      invokeListener(rawListener, event);
    };
    cacheListener.listener = listener;
  }

  if (options.signal) {
    const { signal } = options;
    const onAbort = () => {
      removeCacheListener(listenerMap, type, rawListener, capture);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    cacheListener.cleanupAbort = () => {
      signal.removeEventListener('abort', onAbort);
    };
  }

  listenerMap.set(type, [...cachedTypeListeners, cacheListener]);
  return cacheListener;
};

/**
 * Installs ONE stable pair of addEventListener/removeEventListener dispatchers on `global`.
 * Keeping function identity stable across bootstrap, mount, and warm remount ensures ESM top-level
 * destructured `const { addEventListener } = __qk_view` bindings always route into the live ledger.
 */
export function createWindowListenerController(global: WindowProxy): WindowListenerController {
  const listenerMap = new Map<string, ListenerMapObject[]>();
  let active = true;
  let disposed = false;

  global.addEventListener = (
    type: string,
    rawListener: EventListenerOrEventListenerObject | null,
    rawOptions?: boolean | AddEventListenerOptions,
  ) => {
    if (!active || disposed || !rawListener) return;
    const addListener = addCacheListener(listenerMap, type, rawListener, rawOptions);
    if (!addListener) return;
    return rawAddEventListener(type, addListener.listener, addListener.options);
  };

  global.removeEventListener = (
    type: string,
    rawListener: EventListenerOrEventListenerObject | null,
    rawOptions?: boolean | AddEventListenerOptions,
  ) => {
    if (!rawListener) return;
    const { listener, capture } = removeCacheListener(listenerMap, type, rawListener, rawOptions);
    return rawRemoveEventListener(type, listener, capture);
  };

  const flush = () => {
    active = false;
    // Snapshot entries and call rawRemoveEventListener directly: never mutate during iteration or call patched global.
    for (const [type, listeners] of listenerMap) {
      for (const { listener, capture, cleanupAbort } of listeners) {
        cleanupAbort?.();
        rawRemoveEventListener(type, listener, capture);
      }
    }
    listenerMap.clear();
  };

  const activate = () => {
    if (!disposed) {
      active = true;
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    flush();
    try {
      global.addEventListener = rawAddEventListener;
      global.removeEventListener = rawRemoveEventListener;
    } catch {
      // Membrane may already be revoked in partial teardown paths.
    }
  };

  return { activate, flush, dispose };
}

export default function patch(global: WindowProxy): Free {
  const controller = createWindowListenerController(global);
  return function free() {
    controller.dispose();
    return () => Promise.resolve();
  };
}
