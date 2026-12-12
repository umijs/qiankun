import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type SandboxController } from '../../core/sandbox';
import { createEventListenerLedger } from '../eventListenerLedger';
import { disposeInterval, mountInterval } from '../interval';
import { type IsolationPlugin, type IsolationPluginConfig } from '../types';

let appSequence = 0;
const controllers: SandboxController[] = [];
const containers: HTMLElement[] = [];

const identityNodeTransformer: IsolationPluginConfig['nodeTransformer'] = (node) => node;

function createDomSandbox(plugins: readonly IsolationPlugin[] = []) {
  const container = document.createElement('div');
  container.innerHTML = '<qiankun-head></qiankun-head>';
  document.body.appendChild(container);
  containers.push(container);

  const controller = createSandbox(`side-effect-leak-${String(appSequence++)}`, {
    container,
    fetch: window.fetch,
    nodeTransformer: identityNodeTransformer,
    plugins,
  });
  controllers.push(controller);
  return {
    container,
    controller,
    win: controller.instance.globalThis,
    doc: controller.instance.globalThis.document,
  };
}

function createJsOnlySandbox(plugins: readonly IsolationPlugin[] = []) {
  const controller = createSandbox(`side-effect-js-${String(appSequence++)}`, {
    fetch: window.fetch,
    nodeTransformer: identityNodeTransformer,
    plugins,
  });
  controllers.push(controller);
  return {
    controller,
    win: controller.instance.globalThis,
  };
}

afterEach(async () => {
  await Promise.all(controllers.splice(0).map(async (controller) => controller.dispose()));
  containers.splice(0).forEach((container) => container.remove());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(['window', 'document'] as const)('%s event listener isolation and lifecycle', (targetKind) => {
  function getTargetPair(sandbox: ReturnType<typeof createDomSandbox>) {
    if (targetKind === 'window') {
      return {
        sandboxTarget: sandbox.win as unknown as EventTarget & Record<string, unknown>,
        realTarget: window as EventTarget,
      };
    }
    return {
      sandboxTarget: sandbox.doc as unknown as EventTarget & Record<string, unknown>,
      realTarget: document as EventTarget,
    };
  }

  it('cleans up all listeners of the same event type without skipping (fixes in-place splice bug)', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);
    await sandbox.controller.mount();

    const calls: string[] = [];
    const l1 = () => calls.push('l1');
    const l2 = () => calls.push('l2');
    const l3 = () => calls.push('l3');
    const l4 = () => calls.push('l4');

    sandboxTarget.addEventListener('multi-same-type', l1);
    sandboxTarget.addEventListener('multi-same-type', l2);
    sandboxTarget.addEventListener('multi-same-type', l3);
    sandboxTarget.addEventListener('multi-same-type', l4);

    realTarget.dispatchEvent(new Event('multi-same-type'));
    expect(calls).toEqual(['l1', 'l2', 'l3', 'l4']);

    calls.length = 0;
    await sandbox.controller.unmount();

    realTarget.dispatchEvent(new Event('multi-same-type'));
    expect(calls).toEqual([]);
  });

  it('detaches listeners via native removeEventListener even if app overwrites removeEventListener', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);
    const originalNativeRemove = realTarget.removeEventListener;
    await sandbox.controller.mount();

    const listener = vi.fn();
    sandboxTarget.addEventListener('override-remove-event', listener);
    sandboxTarget.removeEventListener = () => {};

    // Native target must never be polluted by the app's overwrite.
    expect(realTarget.removeEventListener).toBe(originalNativeRemove);

    realTarget.dispatchEvent(new Event('override-remove-event'));
    expect(listener).toHaveBeenCalledTimes(1);

    await sandbox.controller.unmount();
    realTarget.dispatchEvent(new Event('override-remove-event'));
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('normalizes boolean and object capture options consistently', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);
    await sandbox.controller.mount();

    const bubbleFn = vi.fn();
    const captureFn = vi.fn();

    // Register with empty object ({} => capture: false) and remove with omitted options.
    sandboxTarget.addEventListener('capture-norm', bubbleFn, {});
    realTarget.dispatchEvent(new Event('capture-norm'));
    expect(bubbleFn).toHaveBeenCalledTimes(1);

    sandboxTarget.removeEventListener('capture-norm', bubbleFn);
    realTarget.dispatchEvent(new Event('capture-norm'));
    expect(bubbleFn).toHaveBeenCalledTimes(1);

    // Register both bubble (false) and capture (true) for the same callback reference.
    sandboxTarget.addEventListener('capture-pair', captureFn, false);
    sandboxTarget.addEventListener('capture-pair', captureFn, { capture: true });
    // Duplicate with equivalent object option must be ignored.
    sandboxTarget.addEventListener('capture-pair', captureFn, { capture: false });

    realTarget.dispatchEvent(new Event('capture-pair'));
    expect(captureFn).toHaveBeenCalledTimes(2);

    // Removing capture: true via boolean true leaves capture: false active.
    sandboxTarget.removeEventListener('capture-pair', captureFn, true);
    realTarget.dispatchEvent(new Event('capture-pair'));
    expect(captureFn).toHaveBeenCalledTimes(3);

    // Unmount clears the remaining capture: false listener.
    await sandbox.controller.unmount();
    realTarget.dispatchEvent(new Event('capture-pair'));
    expect(captureFn).toHaveBeenCalledTimes(3);
  });

  it('supports once listeners for functions, handleEvent objects, throwing callbacks, and self re-registration', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);
    await sandbox.controller.mount();

    // 1. handleEvent object with once: true preserves `this` and fires only once.
    const objectEvents: string[] = [];
    const listenerObj = {
      tag: 'obj-once',
      handleEvent(event: Event) {
        objectEvents.push(`${this.tag}:${event.type}`);
      },
    };
    sandboxTarget.addEventListener('once-obj', listenerObj, { once: true });
    realTarget.dispatchEvent(new Event('once-obj'));
    realTarget.dispatchEvent(new Event('once-obj'));
    expect(objectEvents).toEqual(['obj-once:once-obj']);

    // Re-registering after once fired must succeed.
    sandboxTarget.addEventListener('once-obj', listenerObj, { once: true });
    realTarget.dispatchEvent(new Event('once-obj'));
    expect(objectEvents).toEqual(['obj-once:once-obj', 'obj-once:once-obj']);

    // 2. Non-once handleEvent object fires repeatedly and is cleaned up on unmount.
    const persistentObjCalls: string[] = [];
    const persistentObj = {
      tag: 'obj-persist',
      handleEvent() {
        persistentObjCalls.push(this.tag);
      },
    };
    sandboxTarget.addEventListener('persist-obj', persistentObj);
    realTarget.dispatchEvent(new Event('persist-obj'));
    realTarget.dispatchEvent(new Event('persist-obj'));
    expect(persistentObjCalls).toEqual(['obj-persist', 'obj-persist']);

    // 3. Throwing once listener (function + handleEvent) still cleans ledger before invoking callback.
    let shouldThrow = true;
    const throwingCalls: string[] = [];
    const throwingFn = () => {
      throwingCalls.push(shouldThrow ? 'throw' : 'ok');
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error('once-fn-boom');
      }
    };
    sandboxTarget.addEventListener('once-throw', throwingFn, { once: true });
    expect(() => realTarget.dispatchEvent(new Event('once-throw'))).toThrowError('once-fn-boom');
    // Re-registering after the throwing once dispatch must succeed because ledger was cleaned.
    sandboxTarget.addEventListener('once-throw', throwingFn, { once: true });
    realTarget.dispatchEvent(new Event('once-throw'));
    expect(throwingCalls).toEqual(['throw', 'ok']);

    let objShouldThrow = true;
    const throwingObj = {
      count: 0,
      handleEvent() {
        this.count += 1;
        if (objShouldThrow) {
          objShouldThrow = false;
          throw new Error('once-obj-boom');
        }
      },
    };
    sandboxTarget.addEventListener('once-obj-throw', throwingObj, { once: true });
    expect(() => realTarget.dispatchEvent(new Event('once-obj-throw'))).toThrowError('once-obj-boom');
    sandboxTarget.addEventListener('once-obj-throw', throwingObj, { once: true });
    realTarget.dispatchEvent(new Event('once-obj-throw'));
    expect(throwingObj.count).toBe(2);

    // 4. Self re-registration inside a once callback succeeds.
    let reRegCount = 0;
    const selfReRegister = () => {
      reRegCount += 1;
      if (reRegCount === 1) {
        sandboxTarget.addEventListener('once-rereg', selfReRegister, { once: true });
      }
    };
    sandboxTarget.addEventListener('once-rereg', selfReRegister, { once: true });
    realTarget.dispatchEvent(new Event('once-rereg'));
    realTarget.dispatchEvent(new Event('once-rereg'));
    realTarget.dispatchEvent(new Event('once-rereg'));
    expect(reRegCount).toBe(2);

    await sandbox.controller.unmount();
    realTarget.dispatchEvent(new Event('persist-obj'));
    expect(persistentObjCalls).toEqual(['obj-persist', 'obj-persist']);
  });

  it('handles AbortSignal cancellation, pre-aborted signals, re-registration, and unmounted aborts', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);

    // Register a bootstrap listener with a signal.
    const bootstrapAc = new AbortController();
    const bootstrapSignalListener = vi.fn();
    sandboxTarget.addEventListener('signal-bootstrap', bootstrapSignalListener, { signal: bootstrapAc.signal });

    await sandbox.controller.mount();

    // Pre-aborted signal is a no-op and allows subsequent registration.
    const preAborted = new AbortController();
    preAborted.abort();
    const listener = vi.fn();
    sandboxTarget.addEventListener('signal-test', listener, { signal: preAborted.signal });
    realTarget.dispatchEvent(new Event('signal-test'));
    expect(listener).not.toHaveBeenCalled();

    // Active signal removes listener on abort and allows re-registration.
    const activeAc = new AbortController();
    sandboxTarget.addEventListener('signal-test', listener, { signal: activeAc.signal });
    realTarget.dispatchEvent(new Event('signal-test'));
    expect(listener).toHaveBeenCalledTimes(1);

    activeAc.abort();
    realTarget.dispatchEvent(new Event('signal-test'));
    expect(listener).toHaveBeenCalledTimes(1);

    // Re-registration after abort must succeed.
    sandboxTarget.addEventListener('signal-test', listener);
    realTarget.dispatchEvent(new Event('signal-test'));
    expect(listener).toHaveBeenCalledTimes(2);

    // Bootstrap signal listener fires while mounted.
    realTarget.dispatchEvent(new Event('signal-bootstrap'));
    expect(bootstrapSignalListener).toHaveBeenCalledTimes(1);

    await sandbox.controller.unmount();
    // Abort bootstrap signal while unmounted -> must NOT re-attach on remount.
    bootstrapAc.abort();

    await sandbox.controller.mount();
    realTarget.dispatchEvent(new Event('signal-bootstrap'));
    expect(bootstrapSignalListener).toHaveBeenCalledTimes(1);
    // Mount listener was also cleared permanently.
    realTarget.dispatchEvent(new Event('signal-test'));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('preserves bootstrap listeners across warm remounts while clearing mount listeners and blocking unmounted late calls', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);

    // Capture references during load phase (before first mount), like ESM top-level destructuring.
    const frozenAdd = sandboxTarget.addEventListener as typeof window.addEventListener;
    const frozenRemove = sandboxTarget.removeEventListener as typeof window.removeEventListener;

    const bootstrapListener = vi.fn();
    const bootstrapOnceListener = vi.fn();
    const removableBootstrapListener = vi.fn();
    frozenAdd('dual-layer-boot', bootstrapListener);
    frozenAdd('dual-layer-boot-once', bootstrapOnceListener, { once: true });
    frozenAdd('dual-layer-boot-removable', removableBootstrapListener);

    // Active during load phase before mount.
    realTarget.dispatchEvent(new Event('dual-layer-boot'));
    expect(bootstrapListener).toHaveBeenCalledTimes(1);

    await sandbox.controller.mount();

    // Frozen reference identity stays identical across bootstrap and mount.
    expect(sandboxTarget.addEventListener).toBe(frozenAdd);
    expect(sandboxTarget.removeEventListener).toBe(frozenRemove);

    const mountListener1 = vi.fn();
    frozenAdd('dual-layer-mount', mountListener1);

    // Explicit removal of a bootstrap listener during mount must be permanent across remounts.
    frozenRemove('dual-layer-boot-removable', removableBootstrapListener);

    realTarget.dispatchEvent(new Event('dual-layer-boot'));
    realTarget.dispatchEvent(new Event('dual-layer-mount'));
    expect(bootstrapListener).toHaveBeenCalledTimes(2);
    expect(mountListener1).toHaveBeenCalledTimes(1);

    // Unmount #1: both layers stop firing.
    await sandbox.controller.unmount();
    const lateWhileUnmounted = vi.fn();
    frozenAdd('dual-layer-late', lateWhileUnmounted);

    realTarget.dispatchEvent(new Event('dual-layer-boot'));
    realTarget.dispatchEvent(new Event('dual-layer-boot-once'));
    realTarget.dispatchEvent(new Event('dual-layer-mount'));
    realTarget.dispatchEvent(new Event('dual-layer-late'));
    expect(bootstrapListener).toHaveBeenCalledTimes(2);
    expect(bootstrapOnceListener).toHaveBeenCalledTimes(0);
    expect(mountListener1).toHaveBeenCalledTimes(1);
    expect(lateWhileUnmounted).toHaveBeenCalledTimes(0);

    // Warm remount #2: bootstrap listeners re-attach, mount #1 & late unmounted listeners stay gone.
    await sandbox.controller.mount();
    const mountListener2 = vi.fn();
    frozenAdd('dual-layer-mount', mountListener2);

    realTarget.dispatchEvent(new Event('dual-layer-boot'));
    realTarget.dispatchEvent(new Event('dual-layer-boot-once'));
    realTarget.dispatchEvent(new Event('dual-layer-boot-removable'));
    realTarget.dispatchEvent(new Event('dual-layer-mount'));
    realTarget.dispatchEvent(new Event('dual-layer-late'));
    expect(bootstrapListener).toHaveBeenCalledTimes(3);
    expect(bootstrapOnceListener).toHaveBeenCalledTimes(1);
    expect(removableBootstrapListener).toHaveBeenCalledTimes(0);
    expect(mountListener1).toHaveBeenCalledTimes(1);
    expect(mountListener2).toHaveBeenCalledTimes(1);
    expect(lateWhileUnmounted).toHaveBeenCalledTimes(0);

    // Unmount #2 -> remount #3: bootstrapOnceListener already fired during mount #2 so must not replay.
    await sandbox.controller.unmount();
    realTarget.dispatchEvent(new Event('dual-layer-boot'));
    expect(bootstrapListener).toHaveBeenCalledTimes(3);

    await sandbox.controller.mount();
    realTarget.dispatchEvent(new Event('dual-layer-boot'));
    realTarget.dispatchEvent(new Event('dual-layer-boot-once'));
    expect(bootstrapListener).toHaveBeenCalledTimes(4);
    expect(bootstrapOnceListener).toHaveBeenCalledTimes(1);
  });

  it('rolls back mount listeners and preserves bootstrap listeners on mount failure, repeated unmount, and loaded-never-mounted dispose', async () => {
    let shouldFailMount = true;
    const mountSideEffectListener = vi.fn();
    const failingPlugin: IsolationPlugin = {
      name: 'failing-mount',
      mount: ({ compartment }) => {
        const target = targetKind === 'window' ? compartment.globalThis : compartment.globalThis.document;
        target.addEventListener('rollback-mount', mountSideEffectListener);
        if (shouldFailMount) {
          throw new Error('mount-failed');
        }
        return () => async () => {};
      },
    };

    const sandbox = createDomSandbox([failingPlugin]);
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);

    const bootstrapListener = vi.fn();
    sandboxTarget.addEventListener('rollback-boot', bootstrapListener);

    await expect(sandbox.controller.mount()).rejects.toThrowError('mount-failed');

    // After mount rollback: neither mount listener nor bootstrap listener is active.
    realTarget.dispatchEvent(new Event('rollback-mount'));
    realTarget.dispatchEvent(new Event('rollback-boot'));
    expect(mountSideEffectListener).toHaveBeenCalledTimes(0);
    expect(bootstrapListener).toHaveBeenCalledTimes(0);

    // Repeated unmount must not discard captured bootstrap rebuilds.
    await sandbox.controller.unmount();
    await sandbox.controller.unmount();

    // Retry mount succeeds: bootstrap listener replays, failed mount's listener does not double-register.
    shouldFailMount = false;
    await sandbox.controller.mount();
    realTarget.dispatchEvent(new Event('rollback-boot'));
    realTarget.dispatchEvent(new Event('rollback-mount'));
    expect(bootstrapListener).toHaveBeenCalledTimes(1);
    expect(mountSideEffectListener).toHaveBeenCalledTimes(1);

    // Repeated unmount after healthy mount keeps bootstrap rebuild intact.
    await sandbox.controller.unmount();
    await sandbox.controller.unmount();
    await sandbox.controller.mount();
    realTarget.dispatchEvent(new Event('rollback-boot'));
    expect(bootstrapListener).toHaveBeenCalledTimes(2);

    // Loaded-but-never-mounted sandbox disposed directly must release bootstrap listeners.
    const neverMounted = createDomSandbox();
    const { sandboxTarget: nmTarget, realTarget: nmRealTarget } = getTargetPair(neverMounted);
    const nmBootstrapListener = vi.fn();
    nmTarget.addEventListener('never-mounted-boot', nmBootstrapListener);
    nmRealTarget.dispatchEvent(new Event('never-mounted-boot'));
    expect(nmBootstrapListener).toHaveBeenCalledTimes(1);

    await neverMounted.controller.dispose();
    nmRealTarget.dispatchEvent(new Event('never-mounted-boot'));
    expect(nmBootstrapListener).toHaveBeenCalledTimes(1);
  });

  it('isolates concurrent instances and host listeners even when sharing the same callback reference', async () => {
    const first = createDomSandbox();
    const second = createDomSandbox();
    const { sandboxTarget: target1, realTarget } = getTargetPair(first);
    const { sandboxTarget: target2 } = getTargetPair(second);

    await first.controller.mount();
    await second.controller.mount();

    const sharedCallback = vi.fn();
    realTarget.addEventListener('shared-ref-event', sharedCallback);
    target1.addEventListener('shared-ref-event', sharedCallback);
    target2.addEventListener('shared-ref-event', sharedCallback);

    try {
      realTarget.dispatchEvent(new Event('shared-ref-event'));
      expect(sharedCallback).toHaveBeenCalledTimes(3);

      // Unmounting first must only remove first's registration.
      await first.controller.unmount();
      sharedCallback.mockClear();
      realTarget.dispatchEvent(new Event('shared-ref-event'));
      expect(sharedCallback).toHaveBeenCalledTimes(2);

      // Unmounting second must leave the host listener intact.
      await second.controller.unmount();
      sharedCallback.mockClear();
      realTarget.dispatchEvent(new Event('shared-ref-event'));
      expect(sharedCallback).toHaveBeenCalledTimes(1);
    } finally {
      realTarget.removeEventListener('shared-ref-event', sharedCallback);
    }
  });

  it('never removes host listeners on duplicate sandbox removeEventListener or remove after once', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);
    await sandbox.controller.mount();

    const shared = vi.fn();
    const onceShared = vi.fn();
    realTarget.addEventListener('host-protect-dup', shared);
    realTarget.addEventListener('host-protect-once', onceShared);

    try {
      // 1. Sandbox removes twice -> second untracked remove must NOT detach host listener.
      sandboxTarget.addEventListener('host-protect-dup', shared);
      sandboxTarget.removeEventListener('host-protect-dup', shared);
      sandboxTarget.removeEventListener('host-protect-dup', shared);

      realTarget.dispatchEvent(new Event('host-protect-dup'));
      expect(shared).toHaveBeenCalledTimes(1);

      // 2. Sandbox removes after once already fired -> must NOT detach host listener.
      sandboxTarget.addEventListener('host-protect-once', onceShared, { once: true });
      realTarget.dispatchEvent(new Event('host-protect-once'));
      expect(onceShared).toHaveBeenCalledTimes(2);

      sandboxTarget.removeEventListener('host-protect-once', onceShared);
      realTarget.dispatchEvent(new Event('host-protect-once'));
      expect(onceShared).toHaveBeenCalledTimes(3);
    } finally {
      realTarget.removeEventListener('host-protect-dup', shared);
      realTarget.removeEventListener('host-protect-once', onceShared);
    }
  });

  it('honors first registration across bootstrap/mount dedup and never replays paused removals, aborts, or consumed once', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);

    // Cross-layer dedup: bootstrap's once/signal/persistent choice wins over duplicate mount registration.
    const bootOnceFn = vi.fn();
    const bootPersistFn = vi.fn();
    const bootSigAc = new AbortController();
    const bootSigFn = vi.fn();
    const pausedRemoveFn = vi.fn();
    const pausedAbortAc = new AbortController();
    const pausedAbortFn = vi.fn();

    sandboxTarget.addEventListener('dedup-once', bootOnceFn, { once: true });
    sandboxTarget.addEventListener('dedup-persist', bootPersistFn);
    sandboxTarget.addEventListener('dedup-sig', bootSigFn, { signal: bootSigAc.signal });
    sandboxTarget.addEventListener('paused-remove', pausedRemoveFn);
    sandboxTarget.addEventListener('paused-abort', pausedAbortFn, { signal: pausedAbortAc.signal });

    await sandbox.controller.mount();

    const mountSigAc = new AbortController();
    sandboxTarget.addEventListener('dedup-once', bootOnceFn);
    sandboxTarget.addEventListener('dedup-persist', bootPersistFn, { once: true });
    sandboxTarget.addEventListener('dedup-sig', bootSigFn, { signal: mountSigAc.signal });

    // bootOnceFn fires once despite mount's non-once duplicate.
    realTarget.dispatchEvent(new Event('dedup-once'));
    realTarget.dispatchEvent(new Event('dedup-once'));
    expect(bootOnceFn).toHaveBeenCalledTimes(1);

    // bootPersistFn fires twice despite mount's once duplicate.
    realTarget.dispatchEvent(new Event('dedup-persist'));
    realTarget.dispatchEvent(new Event('dedup-persist'));
    expect(bootPersistFn).toHaveBeenCalledTimes(2);

    // Aborting mount's ignored signal does not remove bootSigFn; aborting bootstrap's signal does.
    mountSigAc.abort();
    realTarget.dispatchEvent(new Event('dedup-sig'));
    expect(bootSigFn).toHaveBeenCalledTimes(1);
    bootSigAc.abort();
    realTarget.dispatchEvent(new Event('dedup-sig'));
    expect(bootSigFn).toHaveBeenCalledTimes(1);

    // Unmount (pause bootstrap), then manually remove one and abort another while paused.
    await sandbox.controller.unmount();
    sandboxTarget.removeEventListener('paused-remove', pausedRemoveFn);
    pausedAbortAc.abort();

    // Warm remount: consumed once, paused manual removal, and paused abort must stay gone.
    await sandbox.controller.mount();
    realTarget.dispatchEvent(new Event('dedup-once'));
    realTarget.dispatchEvent(new Event('paused-remove'));
    realTarget.dispatchEvent(new Event('paused-abort'));
    expect(bootOnceFn).toHaveBeenCalledTimes(1);
    expect(pausedRemoveFn).not.toHaveBeenCalled();
    expect(pausedAbortFn).not.toHaveBeenCalled();
  });

  it('handles synchronous dispatch and same-key re-registration inside an earlier user abort callback', async () => {
    const sandbox = createDomSandbox();
    const { sandboxTarget, realTarget } = getTargetPair(sandbox);
    await sandbox.controller.mount();

    const ac = new AbortController();
    const listener = vi.fn();
    let callsDuringAbortDispatch = -1;

    // Registered BEFORE sandboxTarget.addEventListener so this runs first when ac.abort() fires.
    ac.signal.addEventListener('abort', () => {
      realTarget.dispatchEvent(new Event('abort-reenter'));
      callsDuringAbortDispatch = listener.mock.calls.length;
      sandboxTarget.addEventListener('abort-reenter', listener);
    });

    sandboxTarget.addEventListener('abort-reenter', listener, { signal: ac.signal });

    ac.abort();
    // Aborted entry must not fire during synchronous dispatch inside the abort handler.
    expect(callsDuringAbortDispatch).toBe(0);

    // Re-registered entry must survive any late cleanup of the aborted entry.
    realTarget.dispatchEvent(new Event('abort-reenter'));
    expect(listener).toHaveBeenCalledTimes(1);

    await sandbox.controller.unmount();
    realTarget.dispatchEvent(new Event('abort-reenter'));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('interval and requestAnimationFrame dual-layer isolation', () => {
  it('reclaims intervals via native clearInterval even if app overwrites window.clearInterval', async () => {
    vi.useFakeTimers();
    const { controller, win } = createJsOnlySandbox();
    await controller.mount();

    const tick = vi.fn();
    win.setInterval(tick, 50);
    (win as unknown as Record<string, unknown>).clearInterval = () => {};

    vi.advanceTimersByTime(150);
    expect(tick).toHaveBeenCalledTimes(3);

    await controller.unmount();
    vi.advanceTimersByTime(300);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('pauses bootstrap intervals on unmount, resumes them on warm remount, and preserves handleId for clearInterval', async () => {
    vi.useFakeTimers();
    const { controller, win } = createJsOnlySandbox();

    // Capture frozen forwarders at load time before mount (ESM top-level snapshot shape).
    const frozenSetInterval = win.setInterval;
    const frozenClearInterval = win.clearInterval;

    const bootArgs: unknown[][] = [];
    const bootHandleId = frozenSetInterval(
      (...args: unknown[]) => {
        bootArgs.push(args);
      },
      100,
      'alpha',
      42,
    );

    vi.advanceTimersByTime(100);
    expect(bootArgs).toEqual([['alpha', 42]]);

    await controller.mount();
    expect(win.setInterval).toBe(frozenSetInterval);
    expect(win.clearInterval).toBe(frozenClearInterval);

    const mountTick = vi.fn();
    frozenSetInterval(mountTick, 100);

    vi.advanceTimersByTime(200);
    expect(bootArgs).toHaveLength(3);
    expect(mountTick).toHaveBeenCalledTimes(2);

    // Unmount pauses bootstrap interval and permanently clears mount interval.
    await controller.unmount();

    // Late async registration while unmounted must be ignored.
    const lateTick = vi.fn();
    expect(frozenSetInterval(lateTick, 50)).toBe(0);

    vi.advanceTimersByTime(300);
    expect(bootArgs).toHaveLength(3);
    expect(mountTick).toHaveBeenCalledTimes(2);
    expect(lateTick).not.toHaveBeenCalled();

    // Warm remount resumes bootstrap interval with original args; mount interval stays cleared.
    await controller.mount();
    vi.advanceTimersByTime(200);
    expect(bootArgs).toHaveLength(5);
    expect(bootArgs[4]).toEqual(['alpha', 42]);
    expect(mountTick).toHaveBeenCalledTimes(2);
    expect(lateTick).not.toHaveBeenCalled();

    // App clears the bootstrap interval using its originally saved handleId.
    frozenClearInterval(bootHandleId);
    vi.advanceTimersByTime(300);
    expect(bootArgs).toHaveLength(5);

    // Remount again: explicitly cleared bootstrap interval must stay cleared.
    await controller.unmount();
    await controller.mount();
    vi.advanceTimersByTime(300);
    expect(bootArgs).toHaveLength(5);
  });

  it('tracks requestAnimationFrame across bootstrap, mount, unmount, warm remount, and classic script freezing', async () => {
    const scheduled = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    const nativeRaf = vi.fn((cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      scheduled.set(id, cb);
      return id;
    });
    const nativeCancelRaf = vi.fn((id: number) => {
      scheduled.delete(id);
    });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(nativeRaf);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(nativeCancelRaf);

    const { controller, win } = createJsOnlySandbox();
    const frozenRaf = win.requestAnimationFrame;
    const frozenCancelRaf = win.cancelAnimationFrame;

    // Classic scripts destructure requestAnimationFrame from `this` in their prelude;
    // verify the Compartment global exposes our stable forwarder.
    const classicCode = controller.instance.transformClassicScript('requestAnimationFrame(fn);');
    expect(classicCode).toContain('requestAnimationFrame');

    const bootRafCb = vi.fn();
    frozenRaf(bootRafCb);
    expect(scheduled.size).toBe(1);

    await controller.mount();
    expect(win.requestAnimationFrame).toBe(frozenRaf);
    expect(win.cancelAnimationFrame).toBe(frozenCancelRaf);

    // Mount-phase rAF loop that forgets to cancel itself.
    let loopTicks = 0;
    const loop = () => {
      loopTicks += 1;
      frozenRaf(loop);
    };
    frozenRaf(loop);
    expect(scheduled.size).toBe(2);

    // Unmount cancels BOTH the unfired bootstrap rAF and the mount rAF loop.
    await controller.unmount();
    expect(scheduled.size).toBe(0);
    expect(bootRafCb).not.toHaveBeenCalled();
    expect(loopTicks).toBe(0);

    // Warm remount replays only the unfired bootstrap rAF (not the mount rAF).
    await controller.mount();
    expect(scheduled.size).toBe(1);

    // Flush the replayed bootstrap rAF once.
    const callbacks = Array.from(scheduled.values());
    scheduled.clear();
    callbacks.forEach((cb) => cb(16));
    expect(bootRafCb).toHaveBeenCalledTimes(1);

    // Now that bootstrap rAF has fired, another unmount -> remount must not replay it.
    await controller.unmount();
    await controller.mount();
    expect(scheduled.size).toBe(0);
  });

  it('cleans up loaded-but-never-mounted intervals, failed mounts, and isolates concurrent instances', async () => {
    vi.useFakeTimers();

    // 1. loaded-but-never-mounted -> dispose
    const neverMounted = createJsOnlySandbox();
    const nmTick = vi.fn();
    neverMounted.win.setInterval(nmTick, 50);
    vi.advanceTimersByTime(100);
    expect(nmTick).toHaveBeenCalledTimes(2);
    await neverMounted.controller.dispose();
    vi.advanceTimersByTime(200);
    expect(nmTick).toHaveBeenCalledTimes(2);

    // 2. mount failure rollback
    let fail = true;
    const failedMountTick = vi.fn();
    const failPlugin: IsolationPlugin = {
      name: 'fail-after-interval',
      mount: ({ compartment }) => {
        compartment.globalThis.setInterval(failedMountTick, 50);
        if (fail) throw new Error('boom');
        return () => async () => {};
      },
    };
    const rollbackSandbox = createJsOnlySandbox([failPlugin]);
    const bootTick = vi.fn();
    rollbackSandbox.win.setInterval(bootTick, 50);
    await expect(rollbackSandbox.controller.mount()).rejects.toThrowError('boom');

    vi.advanceTimersByTime(200);
    expect(failedMountTick).not.toHaveBeenCalled();
    expect(bootTick).not.toHaveBeenCalled();

    fail = false;
    await rollbackSandbox.controller.mount();
    vi.advanceTimersByTime(100);
    expect(bootTick).toHaveBeenCalledTimes(2);
    expect(failedMountTick).toHaveBeenCalledTimes(2);

    // 3. concurrent instances + host interval
    const appA = createJsOnlySandbox();
    const appB = createJsOnlySandbox();
    await appA.controller.mount();
    await appB.controller.mount();

    const hostTick = vi.fn();
    const tickA = vi.fn();
    const tickB = vi.fn();
    const hostId = window.setInterval(hostTick, 50);
    appA.win.setInterval(tickA, 50);
    appB.win.setInterval(tickB, 50);

    try {
      vi.advanceTimersByTime(100);
      expect(hostTick).toHaveBeenCalledTimes(2);
      expect(tickA).toHaveBeenCalledTimes(2);
      expect(tickB).toHaveBeenCalledTimes(2);

      await appA.controller.unmount();
      vi.advanceTimersByTime(100);
      expect(tickA).toHaveBeenCalledTimes(2);
      expect(tickB).toHaveBeenCalledTimes(4);
      expect(hostTick).toHaveBeenCalledTimes(4);
    } finally {
      window.clearInterval(hostId);
    }
  });
});

describe('ESM frozen bindings and Membrane directGlobalKeys fast-path invariants', () => {
  it('exposes stable forwarders before mount without polluting latestSetProp, and serves both initial and lazy modules across remounts', async () => {
    vi.useFakeTimers();
    const sandbox = createDomSandbox();

    // Bootstrap plugins install stable forwarders via defineUnshadowableGlobals (directGlobalKeys),
    // which must never pollute latestSetProp.
    expect(sandbox.controller.instance.latestSetProp).toBeUndefined();

    // Initial ESM module snapshot captured BEFORE first mount:
    const esmView = sandbox.controller.instance.getEsmGlobalsView();
    const initialSetInterval = esmView.setInterval as typeof window.setInterval;
    const initialAddEventListener = esmView.addEventListener as typeof window.addEventListener;
    const initialDocument = esmView.document as Document;

    // Repeated reads return the exact same function identity (no per-read rebind wrapper).
    expect(sandbox.win.setInterval).toBe(initialSetInterval);
    expect(sandbox.win.addEventListener).toBe(initialAddEventListener);
    expect(initialDocument.addEventListener).toBe(sandbox.doc.addEventListener);

    const bootWinListener = vi.fn();
    const bootDocListener = vi.fn();
    const bootTimerTick = vi.fn();
    initialAddEventListener('esm-boot-win', bootWinListener);
    initialDocument.addEventListener('esm-boot-doc', bootDocListener);
    initialSetInterval(bootTimerTick, 100);

    // Mount #1: a lazy module dynamically loads during mount #1 and freezes its own bindings.
    await sandbox.controller.mount();
    const lazyView = sandbox.controller.instance.getEsmGlobalsView();
    const lazySetInterval = lazyView.setInterval as typeof window.setInterval;
    const lazyAddEventListener = lazyView.addEventListener as typeof window.addEventListener;
    const lazyDocument = lazyView.document as Document;

    expect(lazySetInterval).toBe(initialSetInterval);
    expect(lazyAddEventListener).toBe(initialAddEventListener);
    expect(lazyDocument).toBe(initialDocument);

    const mount1WinListener = vi.fn();
    const mount1DocListener = vi.fn();
    const mount1TimerTick = vi.fn();
    lazyAddEventListener('esm-mount-win', mount1WinListener);
    lazyDocument.addEventListener('esm-mount-doc', mount1DocListener);
    lazySetInterval(mount1TimerTick, 100);

    // Unmount #1: everything stops.
    await sandbox.controller.unmount();
    window.dispatchEvent(new Event('esm-boot-win'));
    window.dispatchEvent(new Event('esm-mount-win'));
    document.dispatchEvent(new Event('esm-boot-doc'));
    document.dispatchEvent(new Event('esm-mount-doc'));
    vi.advanceTimersByTime(200);
    expect(bootWinListener).not.toHaveBeenCalled();
    expect(bootDocListener).not.toHaveBeenCalled();
    expect(bootTimerTick).not.toHaveBeenCalled();
    expect(mount1WinListener).not.toHaveBeenCalled();
    expect(mount1DocListener).not.toHaveBeenCalled();
    expect(mount1TimerTick).not.toHaveBeenCalled();

    // Warm remount #2: cached lazy module uses its ALREADY-FROZEN references from mount #1!
    await sandbox.controller.mount();
    const mount2WinListener = vi.fn();
    const mount2DocListener = vi.fn();
    const mount2TimerTick = vi.fn();
    lazyAddEventListener('esm-mount-win', mount2WinListener);
    lazyDocument.addEventListener('esm-mount-doc', mount2DocListener);
    lazySetInterval(mount2TimerTick, 100);

    window.dispatchEvent(new Event('esm-boot-win'));
    window.dispatchEvent(new Event('esm-mount-win'));
    document.dispatchEvent(new Event('esm-boot-doc'));
    document.dispatchEvent(new Event('esm-mount-doc'));
    vi.advanceTimersByTime(100);

    expect(bootWinListener).toHaveBeenCalledTimes(1);
    expect(bootDocListener).toHaveBeenCalledTimes(1);
    expect(bootTimerTick).toHaveBeenCalledTimes(1);
    expect(mount1WinListener).toHaveBeenCalledTimes(0);
    expect(mount1DocListener).toHaveBeenCalledTimes(0);
    expect(mount1TimerTick).toHaveBeenCalledTimes(0);
    expect(mount2WinListener).toHaveBeenCalledTimes(1);
    expect(mount2DocListener).toHaveBeenCalledTimes(1);
    expect(mount2TimerTick).toHaveBeenCalledTimes(1);

    // Unmount #2: mount #2 effects registered via mount #1's frozen lazy references are STILL cleaned up!
    await sandbox.controller.unmount();
    window.dispatchEvent(new Event('esm-boot-win'));
    window.dispatchEvent(new Event('esm-mount-win'));
    document.dispatchEvent(new Event('esm-boot-doc'));
    document.dispatchEvent(new Event('esm-mount-doc'));
    vi.advanceTimersByTime(200);

    expect(bootWinListener).toHaveBeenCalledTimes(1);
    expect(bootDocListener).toHaveBeenCalledTimes(1);
    expect(bootTimerTick).toHaveBeenCalledTimes(1);
    expect(mount2WinListener).toHaveBeenCalledTimes(1);
    expect(mount2DocListener).toHaveBeenCalledTimes(1);
    expect(mount2TimerTick).toHaveBeenCalledTimes(1);
  });

  it('prevents a stale mount-epoch free from clobbering a newer active mount epoch', () => {
    vi.useFakeTimers();

    // 1. EventListenerLedger cross-epoch free
    const ledger = createEventListenerLedger({
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
    });
    const freeEpoch1 = ledger.enterMount();
    const epoch1Listener = vi.fn();
    ledger.addEventListener('cross-epoch-ev', epoch1Listener);

    const freeEpoch2 = ledger.enterMount();
    const epoch2Listener = vi.fn();
    ledger.addEventListener('cross-epoch-ev', epoch2Listener);

    // Calling stale epoch-1 free must not disrupt epoch-2's phase or listener.
    freeEpoch1();
    window.dispatchEvent(new Event('cross-epoch-ev'));
    expect(epoch1Listener).not.toHaveBeenCalled();
    expect(epoch2Listener).toHaveBeenCalledTimes(1);

    // Epoch 2 remains mounted and accepts new listeners until freeEpoch2 runs.
    const epoch2LateListener = vi.fn();
    ledger.addEventListener('cross-epoch-ev', epoch2LateListener);
    window.dispatchEvent(new Event('cross-epoch-ev'));
    expect(epoch2Listener).toHaveBeenCalledTimes(2);
    expect(epoch2LateListener).toHaveBeenCalledTimes(1);

    freeEpoch2();
    ledger.dispose();

    // 2. Interval ledger cross-epoch free
    const { controller, win } = createJsOnlySandbox();
    const freeIntervalEpoch1 = mountInterval(controller.instance);
    const tick1 = vi.fn();
    win.setInterval(tick1, 50);

    const freeIntervalEpoch2 = mountInterval(controller.instance);
    const tick2 = vi.fn();
    win.setInterval(tick2, 50);

    freeIntervalEpoch1();
    vi.advanceTimersByTime(100);
    expect(tick1).not.toHaveBeenCalled();
    expect(tick2).toHaveBeenCalledTimes(2);

    freeIntervalEpoch2();
    disposeInterval(controller.instance);
  });

  it('retires previous mount generation immediately on consecutive enterMount with the same listener reference', () => {
    const ledger = createEventListenerLedger({
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
    });

    const shared = vi.fn();
    const free1 = ledger.enterMount();
    ledger.addEventListener('same-fn-consecutive-mount', shared);

    // Second enterMount retires epoch 1 before epoch 2 registers the exact same callback.
    const free2 = ledger.enterMount();
    ledger.addEventListener('same-fn-consecutive-mount', shared);

    // Fires exactly once before stale free1() runs.
    window.dispatchEvent(new Event('same-fn-consecutive-mount'));
    expect(shared).toHaveBeenCalledTimes(1);

    // Stale free1() must not detach epoch 2's listener.
    free1();
    window.dispatchEvent(new Event('same-fn-consecutive-mount'));
    expect(shared).toHaveBeenCalledTimes(2);

    // Active free2() detaches epoch 2's listener.
    free2();
    window.dispatchEvent(new Event('same-fn-consecutive-mount'));
    expect(shared).toHaveBeenCalledTimes(2);

    ledger.dispose();
  });

  it('reads each addEventListener options getter only once and preserves omitted passive across warm remount', () => {
    const passedOptions: Array<boolean | AddEventListenerOptions | undefined> = [];
    const ledger = createEventListenerLedger({
      addEventListener(type, listener, options) {
        passedOptions.push(options);
        window.addEventListener(type, listener, options);
      },
      removeEventListener: window.removeEventListener.bind(window),
    });

    let captureReads = 0;
    let onceReads = 0;
    let passiveReads = 0;
    let signalReads = 0;
    const rawOpts: AddEventListenerOptions = {
      get capture() {
        captureReads += 1;
        return false;
      },
      get once() {
        onceReads += 1;
        return false;
      },
      get passive() {
        passiveReads += 1;
        return undefined;
      },
      get signal() {
        signalReads += 1;
        return undefined;
      },
    };

    const fn = vi.fn();
    ledger.addEventListener('opts-getter-once', fn, rawOpts);
    expect({ captureReads, onceReads, passiveReads, signalReads }).toEqual({
      captureReads: 1,
      onceReads: 1,
      passiveReads: 1,
      signalReads: 1,
    });
    expect(passedOptions[0]).toEqual({ capture: false });
    expect('passive' in (passedOptions[0] as AddEventListenerOptions)).toBe(false);

    // Warm remount must reuse the normalized snapshot without re-reading user getters.
    ledger.detachBootstrap();
    ledger.reattachBootstrap();
    expect({ captureReads, onceReads, passiveReads, signalReads }).toEqual({
      captureReads: 1,
      onceReads: 1,
      passiveReads: 1,
      signalReads: 1,
    });

    // Explicit passive: false is forwarded verbatim during an active mount.
    const freeMount = ledger.enterMount();
    const passiveFalseFn = vi.fn();
    ledger.addEventListener('opts-passive-false', passiveFalseFn, { passive: false });
    expect(passedOptions[2]).toEqual({ capture: false, passive: false });

    freeMount();
    ledger.dispose();
  });

  it('supports paused bootstrap clearInterval, native handleId collisions on remount, and clearTimeout interoperability', async () => {
    vi.useFakeTimers();

    // 1. Clearing a bootstrap interval while unmounted prevents warm remount replay,
    //    and clearing an untracked setTimeout handle still forwards to native clearInterval.
    const { controller, win } = createJsOnlySandbox();
    const bootTick = vi.fn();
    const bootId = win.setInterval(bootTick, 50);
    await controller.mount();
    await controller.unmount();

    win.clearInterval(bootId);
    await controller.mount();
    vi.advanceTimersByTime(150);
    expect(bootTick).not.toHaveBeenCalled();

    const timeoutTick = vi.fn();
    const timeoutId = window.setTimeout(timeoutTick, 50);
    win.clearInterval(timeoutId);
    vi.advanceTimersByTime(100);
    expect(timeoutTick).not.toHaveBeenCalled();

    // 2. Recycled native timer IDs during warm remount do not collide with existing bootstrap handles.
    let nextNativeId = 1;
    const activeNative = new Map<number, () => void>();
    vi.spyOn(window, 'setInterval').mockImplementation(((cb: TimerHandler) => {
      const id = nextNativeId++;
      activeNative.set(id, cb as () => void);
      return id;
    }) as typeof window.setInterval);
    vi.spyOn(window, 'clearInterval').mockImplementation(((id?: number) => {
      if (id !== undefined) activeNative.delete(id);
    }) as typeof window.clearInterval);

    const collide = createJsOnlySandbox();
    const bootCb = vi.fn();
    const bootHandle = collide.win.setInterval(bootCb, 50); // gets nativeId = 1, external id = 1
    await collide.controller.mount();
    await collide.controller.unmount(); // clears nativeId = 1; external id = 1 stays reserved

    nextNativeId = 2; // Boot re-attaches with nativeId = 2 while preserving external handle 1
    await collide.controller.mount();
    nextNativeId = 1; // Runtime recycles freed nativeId = 1 for the new mount interval
    const mountCb = vi.fn();
    const mountHandle = collide.win.setInterval(mountCb, 50);
    expect(mountHandle).not.toBe(bootHandle);
    expect(activeNative.size).toBe(2);

    collide.win.clearInterval(bootHandle);
    expect(activeNative.size).toBe(1);
    expect(activeNative.has(1)).toBe(true);
    collide.win.clearInterval(mountHandle);
    expect(activeNative.size).toBe(0);
  });
});
