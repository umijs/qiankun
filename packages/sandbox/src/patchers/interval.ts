/**
 * @author Kuitos
 * @since 2019-04-11
 */
import { nativeGlobal } from '../consts';
import { type Free, type IsolationPluginContext } from './types';

/* eslint-disable @typescript-eslint/unbound-method */
const fnCall = Function.prototype.call;
const fnApply = Function.prototype.apply;
/* eslint-enable @typescript-eslint/unbound-method */

type PluginCompartment = IsolationPluginContext['compartment'];
type TimerLedger = ReturnType<typeof createTimerLedger>;

interface TimerEntry {
  id: number;
  pool: Map<number, TimerEntry>;
  owner: Set<TimerEntry>;
  stop?: () => void;
  start: (entry: TimerEntry) => { nativeId: number; stop: () => void };
}

const timerLedgers = new WeakMap<PluginCompartment, TimerLedger>();
const noop = () => {};
const noopRebuild = () => Promise.resolve();
const desc = (value: unknown): PropertyDescriptor => ({ value, writable: true, enumerable: true, configurable: true });

function callNativeSetInterval(handler: TimerHandler, timeout: number | undefined, args: unknown[]): number {
  const fn = nativeGlobal.setInterval;
  if (args.length > 0) return fnApply.call(fn, nativeGlobal, [handler, timeout, ...args]) as number;
  if (timeout !== undefined) return fnCall.call(fn, nativeGlobal, handler, timeout) as number;
  return fnCall.call(fn, nativeGlobal, handler) as number;
}

function createTimerLedger() {
  const intervals = new Map<number, TimerEntry>();
  const rafs = new Map<number, TimerEntry>();
  const boot = new Set<TimerEntry>();
  let accepting: Set<TimerEntry> | undefined = boot;
  let bootAttached = true;
  let paused = false;
  let disposed = false;
  let syntheticId = 1_000_000_000;

  const detach = (e: TimerEntry) => {
    const { stop } = e;
    if (!stop) return;
    e.stop = undefined;
    stop();
  };

  const drop = (e: TimerEntry) => {
    if (!e.owner.delete(e)) return;
    if (e.pool.get(e.id) === e) e.pool.delete(e.id);
    detach(e);
  };

  const attach = (e: TimerEntry) => {
    if (!e.stop) e.stop = e.start(e).stop;
  };

  const register = (pool: Map<number, TimerEntry>, owner: Set<TimerEntry>, start: TimerEntry['start']): number => {
    const entry: TimerEntry = { id: 0, pool, owner, start };
    let id: number;
    if (paused) {
      id = ++syntheticId;
      while (pool.has(id)) id = ++syntheticId;
    } else {
      const { nativeId, stop } = start(entry);
      id = nativeId;
      while (pool.has(id)) id = ++syntheticId;
      entry.stop = stop;
    }
    entry.id = id;
    owner.add(entry);
    pool.set(id, entry);
    return id;
  };

  const clearHandle = (pool: Map<number, TimerEntry>, id: number, nativeClear: (handle: number) => void) => {
    const entry = pool.get(id);
    if (entry) {
      drop(entry);
      return;
    }
    if (!disposed) fnCall.call(nativeClear, nativeGlobal, id);
  };

  const retireMount = () => {
    const prev = accepting;
    accepting = undefined;
    if (prev && prev !== boot) {
      for (const e of prev) drop(e);
    }
  };

  const hasRaf =
    typeof nativeGlobal.requestAnimationFrame === 'function' && typeof nativeGlobal.cancelAnimationFrame === 'function';

  const setInterval = (handler: TimerHandler, timeout?: number, ...args: unknown[]): number => {
    if (!accepting) return 0;
    let wrapped: TimerHandler | undefined;
    return register(intervals, accepting, (entry) => {
      wrapped ??=
        typeof handler === 'function'
          ? function onSandboxedInterval(this: unknown, ...cbArgs: unknown[]): unknown {
              return entry.stop ? fnApply.call(handler, this, cbArgs) : undefined;
            }
          : handler;
      const clearFn = nativeGlobal.clearInterval;
      const nativeId = callNativeSetInterval(wrapped, timeout, args);
      return { nativeId, stop: () => void fnCall.call(clearFn, nativeGlobal, nativeId) };
    });
  };

  const clearInterval = (id?: number): void => {
    if (id !== undefined) clearHandle(intervals, id, nativeGlobal.clearInterval);
  };

  const requestAnimationFrame = hasRaf
    ? (callback: FrameRequestCallback): number => {
        if (!accepting) return 0;
        let wrapped: FrameRequestCallback | undefined;
        return register(rafs, accepting, (entry) => {
          wrapped ??= (timestamp: number) => {
            if (!entry.stop) return;
            entry.stop = undefined;
            drop(entry);
            callback(timestamp);
          };
          const cancelFn = nativeGlobal.cancelAnimationFrame;
          const nativeId = fnCall.call(nativeGlobal.requestAnimationFrame, nativeGlobal, wrapped) as number;
          return { nativeId, stop: () => void fnCall.call(cancelFn, nativeGlobal, nativeId) };
        });
      }
    : undefined;

  const cancelAnimationFrame = hasRaf
    ? (handle: number): void => clearHandle(rafs, handle, nativeGlobal.cancelAnimationFrame)
    : undefined;

  return {
    setInterval,
    clearInterval,
    requestAnimationFrame,
    cancelAnimationFrame,
    enterMount() {
      if (disposed) return noop;
      paused = false;
      retireMount();
      const mine = new Set<TimerEntry>();
      accepting = mine;
      return () => {
        if (accepting === mine) retireMount();
      };
    },
    detachBootstrap() {
      if (accepting === boot) accepting = undefined;
      bootAttached = false;
      paused = false;
      for (const e of boot) detach(e);
    },
    reattachBootstrap() {
      if (disposed || bootAttached) return;
      bootAttached = true;
      if (paused) return;
      for (const e of boot) attach(e);
    },
    pause() {
      if (disposed || paused) return;
      paused = true;
      for (const e of boot) detach(e);
      if (accepting && accepting !== boot) {
        for (const e of accepting) detach(e);
      }
    },
    resume() {
      if (disposed || !paused) return;
      paused = false;
      if (bootAttached) {
        for (const e of boot) attach(e);
      }
      if (accepting && accepting !== boot) {
        for (const e of accepting) attach(e);
      }
    },
    dispose() {
      disposed = true;
      paused = false;
      retireMount();
      bootAttached = false;
      for (const e of boot) drop(e);
    },
  };
}

function ensureTimerLedger(compartment: PluginCompartment): TimerLedger {
  let ledger = timerLedgers.get(compartment);
  if (ledger) return ledger;

  ledger = createTimerLedger();
  timerLedgers.set(compartment, ledger);

  const globals: Record<string, PropertyDescriptor> = {
    setInterval: desc(ledger.setInterval),
    clearInterval: desc(ledger.clearInterval),
  };
  if (ledger.requestAnimationFrame && ledger.cancelAnimationFrame) {
    globals.requestAnimationFrame = desc(ledger.requestAnimationFrame);
    globals.cancelAnimationFrame = desc(ledger.cancelAnimationFrame);
  }
  // Install stable forwarders through Compartment's unshadowable global path so ESM top-level
  // destructuring, classic scripts (including rAF), and lazy modules share one stable reference.
  compartment.defineUnshadowableGlobals(globals);
  return ledger;
}

export function bootstrapInterval(compartment: PluginCompartment): Free {
  const ledger = ensureTimerLedger(compartment);
  return () => {
    ledger.detachBootstrap();
    return async () => {
      ledger.reattachBootstrap();
    };
  };
}

export function mountInterval(compartment: PluginCompartment): Free {
  const freeMount = ensureTimerLedger(compartment).enterMount();
  return () => {
    freeMount();
    return noopRebuild;
  };
}

export function pauseInterval(compartment: PluginCompartment): void {
  timerLedgers.get(compartment)?.pause();
}

export function resumeInterval(compartment: PluginCompartment): void {
  timerLedgers.get(compartment)?.resume();
}

export function disposeInterval(compartment: PluginCompartment): void {
  const ledger = timerLedgers.get(compartment);
  if (!ledger) return;
  timerLedgers.delete(compartment);
  ledger.dispose();
}
