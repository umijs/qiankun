/**
 * @author Kuitos
 * @since 2019-04-11
 */

import { type Free } from './types';

const rawWindowInterval = window.setInterval as unknown as Window['setInterval'];
const rawWindowClearInterval = window.clearInterval as unknown as Window['clearInterval'];
const rawWindowTimeout = window.setTimeout as unknown as Window['setTimeout'];
const rawWindowClearTimeout = window.clearTimeout as unknown as Window['clearTimeout'];
const rawRequestAnimationFrame =
  typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame : undefined;
const rawCancelAnimationFrame =
  typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame : undefined;

export type TimerController = {
  activate: () => void;
  flush: () => void;
  dispose: () => void;
};

/**
 * Installs ONE stable set of timer/rAF dispatchers on `global` for the compartment's lifetime so
 * ESM top-level destructured `const { setInterval, setTimeout, requestAnimationFrame } = __qk_view`
 * and classic unshadowable bindings always route into the active ledger across mount/remount cycles.
 */
export function createTimerController(global: Window): TimerController {
  const intervals = new Set<number>();
  const timeouts = new Set<number>();
  const rafs = new Set<number>();
  let active = true;
  let disposed = false;

  global.clearInterval = (intervalId?: number) => {
    if (intervalId !== undefined) intervals.delete(intervalId);
    return rawWindowClearInterval.call(window, intervalId);
  };

  global.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (!active || disposed) return 0;
    const intervalId = rawWindowInterval.call(window, handler, timeout, ...args);
    intervals.add(intervalId);
    return intervalId;
  }) as Window['setInterval'];

  global.clearTimeout = (timeoutId?: number) => {
    if (timeoutId !== undefined) timeouts.delete(timeoutId);
    return rawWindowClearTimeout.call(window, timeoutId);
  };

  global.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (!active || disposed) return 0;
    if (typeof handler === 'function') {
      let timeoutId = 0;
      const wrapped = (...callbackArgs: unknown[]) => {
        timeouts.delete(timeoutId);
        if (!active || disposed) return;
        (handler as (...a: unknown[]) => unknown)(...callbackArgs);
      };
      timeoutId = rawWindowTimeout.call(window, wrapped, timeout, ...args);
      timeouts.add(timeoutId);
      return timeoutId;
    }
    const timeoutId = rawWindowTimeout.call(window, handler, timeout, ...args);
    timeouts.add(timeoutId);
    return timeoutId;
  }) as Window['setTimeout'];

  if (rawRequestAnimationFrame && rawCancelAnimationFrame) {
    global.cancelAnimationFrame = (handle: number) => {
      rafs.delete(handle);
      return rawCancelAnimationFrame.call(window, handle);
    };

    global.requestAnimationFrame = (callback: FrameRequestCallback) => {
      if (!active || disposed) return 0;
      let handle = 0;
      const wrapped: FrameRequestCallback = (time) => {
        rafs.delete(handle);
        if (!active || disposed) return;
        callback(time);
      };
      handle = rawRequestAnimationFrame.call(window, wrapped);
      rafs.add(handle);
      return handle;
    };
  }

  const flush = () => {
    active = false;
    // Clear via raw host APIs directly so app monkey-patching cannot bypass teardown.
    for (const id of intervals) rawWindowClearInterval.call(window, id);
    intervals.clear();
    for (const id of timeouts) rawWindowClearTimeout.call(window, id);
    timeouts.clear();
    if (rawCancelAnimationFrame) {
      for (const id of rafs) rawCancelAnimationFrame.call(window, id);
    }
    rafs.clear();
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
      global.setInterval = rawWindowInterval;
      global.clearInterval = rawWindowClearInterval;
      global.setTimeout = rawWindowTimeout;
      global.clearTimeout = rawWindowClearTimeout;
      if (rawRequestAnimationFrame && rawCancelAnimationFrame) {
        global.requestAnimationFrame = rawRequestAnimationFrame;
        global.cancelAnimationFrame = rawCancelAnimationFrame;
      }
    } catch {
      // Membrane may already be revoked in partial teardown paths.
    }
  };

  return { activate, flush, dispose };
}

export default function patch(global: Window): Free {
  const controller = createTimerController(global);
  return function free() {
    controller.dispose();
    return () => Promise.resolve();
  };
}
