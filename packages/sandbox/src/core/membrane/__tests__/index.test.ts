import { describe, expect, it } from 'vitest';
import { Membrane } from '..';

describe('terminal membrane disposal', () => {
  it('revokes retained views even when app globals are non-configurable', () => {
    const sharedHostObject = { value: 'host' };
    const host = { sharedHostObject } as unknown as WindowProxy;
    const membrane = new Membrane(host, {});
    const view = membrane.globalThisView;
    Object.defineProperty(view, 'appState', { value: { largeState: true }, configurable: false });

    membrane.dispose();
    membrane.dispose();

    expect(() => Reflect.get(view, 'appState')).toThrow(TypeError);
    expect(() => Reflect.get(view, 'sharedHostObject')).toThrow(TypeError);
    expect(() => Reflect.set(view, 'lateWrite', true)).toThrow(TypeError);
    expect(() => membrane.target).toThrow('Membrane has been disposed');
    expect(() => membrane.unlock()).toThrow('Membrane has been disposed');
    expect(host.sharedHostObject).toBe(sharedHostObject);
  });
});

function createCountedGlobal() {
  const rawGlobal: Record<string, unknown> = {};
  for (let index = 0; index < 128; index++) {
    rawGlobal[`configurable${index}`] = index;
  }
  Object.defineProperties(rawGlobal, {
    locked: {
      configurable: false,
      enumerable: true,
      value: 'host',
      writable: false,
    },
    lockedGetter: {
      configurable: false,
      enumerable: true,
      get(this: Record<string, unknown>) {
        return this.marker;
      },
    },
    lockedWritable: {
      configurable: false,
      enumerable: true,
      value: 'host',
      writable: true,
    },
    marker: {
      configurable: true,
      enumerable: true,
      value: 'host-marker',
      writable: true,
    },
  });

  let descriptorReads = 0;
  const globalContext = new Proxy(rawGlobal, {
    getOwnPropertyDescriptor(target, property) {
      descriptorReads++;
      return Reflect.getOwnPropertyDescriptor(target, property);
    },
  });

  return {
    getDescriptorReads: () => descriptorReads,
    globalContext: globalContext as unknown as WindowProxy,
    rawGlobal,
  };
}

describe('non-configurable global properties', () => {
  it('materializes host descriptors only when proxy invariants require them', () => {
    const { getDescriptorReads, globalContext } = createCountedGlobal();
    const membrane = new Membrane(globalContext, {});

    expect(getDescriptorReads()).toBe(0);
    expect(Reflect.ownKeys(membrane.globalThisView)).toContain('locked');
    expect(getDescriptorReads()).toBe(0);

    expect(Object.getOwnPropertyDescriptor(membrane.globalThisView, 'locked')).toEqual({
      configurable: false,
      enumerable: true,
      value: 'host',
      writable: false,
    });
    expect(getDescriptorReads()).toBeGreaterThan(0);
  });

  it('keeps non-configurable data and accessor behavior after lazy materialization', () => {
    const { globalContext, rawGlobal } = createCountedGlobal();
    const membrane = new Membrane(globalContext, {});
    const proxy = membrane.globalThisView as unknown as Record<string, unknown>;

    expect(proxy.lockedGetter).toBe('host-marker');
    expect(Object.getOwnPropertyDescriptor(proxy, 'lockedGetter')?.configurable).toBe(false);
    expect(proxy.lockedGetter).toBe('host-marker');

    expect(Reflect.set(proxy, 'lockedWritable', 'sandbox')).toBe(true);
    expect(proxy.lockedWritable).toBe('sandbox');
    expect(rawGlobal.lockedWritable).toBe('host');

    expect(() => Object.defineProperty(proxy, 'locked', { value: 'sandbox' })).toThrow(TypeError);
    expect(proxy.locked).toBe('host');
    expect(() => Reflect.deleteProperty(proxy, 'locked')).toThrow(TypeError);
  });

  it('supports descriptor enumeration without violating proxy invariants', () => {
    const { globalContext } = createCountedGlobal();
    const membrane = new Membrane(globalContext, {});

    expect(Object.getOwnPropertyNames(membrane.globalThisView)).toContain('locked');
    expect(Object.getOwnPropertyDescriptors(membrane.globalThisView).locked).toEqual({
      configurable: false,
      enumerable: true,
      value: 'host',
      writable: false,
    });
  });

  it('never materializes a shielded internal key on set, keeping the host accessor unreachable', () => {
    const rawGlobal: Record<string, unknown> = {};
    const hostAccessor = () => 'host-instance-accessor';
    Object.defineProperty(rawGlobal, '__qk_r_test', {
      configurable: false,
      enumerable: false,
      value: hostAccessor,
      writable: false,
    });
    const membrane = new Membrane(rawGlobal as unknown as WindowProxy, {});
    const proxy = membrane.globalThisView as unknown as Record<string, unknown>;

    // shielded before any write
    expect(proxy.__qk_r_test).toBeUndefined();
    expect('__qk_r_test' in proxy).toBe(false);

    // a write behaves like defining a brand-new app-own global rather than
    // copying the non-configurable host descriptor onto the target
    proxy.__qk_r_test = 'sandbox-own';

    expect(proxy.__qk_r_test).toBe('sandbox-own');
    expect(Object.getOwnPropertyDescriptor(proxy, '__qk_r_test')?.configurable).toBe(true);
    expect(rawGlobal.__qk_r_test).toBe(hostAccessor);
    expect(delete proxy.__qk_r_test).toBe(true);
    expect(proxy.__qk_r_test).toBeUndefined();
  });

  it('keeps explicit globals ahead of the host global without scanning host descriptors', () => {
    const { getDescriptorReads, globalContext } = createCountedGlobal();
    const membrane = new Membrane(
      globalContext,
      {},
      {
        globals: {
          locked: {
            configurable: false,
            enumerable: true,
            value: 'compartment',
            writable: false,
          },
        },
      },
    );

    expect(getDescriptorReads()).toBe(0);
    expect((membrane.globalThisView as unknown as Record<string, unknown>).locked).toBe('compartment');
    expect(getDescriptorReads()).toBe(0);
  });

  it('returns globals defined after construction directly without native rebinding', () => {
    const membrane = new Membrane(window, { fetch: true });
    const customFetch = () => 'custom';

    membrane.defineUnshadowableGlobals({
      fetch: { value: customFetch, configurable: true, writable: true },
    });

    expect((membrane.globalThisView as unknown as Record<string, unknown>).fetch).toBe(customFetch);
  });

  it('skips host descriptor inspection for non-function and non-native function reads', () => {
    const { getDescriptorReads, globalContext, rawGlobal } = createCountedGlobal();
    const customFn = function customAppHelper() {
      return 'app-helper';
    };
    rawGlobal.appNumber = 42;
    rawGlobal.appObject = { ok: true };
    rawGlobal.customAppHelper = customFn;

    const membrane = new Membrane(globalContext, {});
    const proxy = membrane.globalThisView as unknown as Record<string, unknown>;

    expect(proxy.appNumber).toBe(42);
    expect(proxy.appObject).toBe(rawGlobal.appObject);
    expect(proxy.customAppHelper).toBe(customFn);
    expect(getDescriptorReads()).toBe(0);
  });

  it('returns frozen native global functions directly and detects late host freezing (#2015)', () => {
    const rawGlobal: Record<string, unknown> = {};
    const frozenDataFn = function frozenData() {
      return 'frozen-data';
    };
    const frozenGetterFn = function frozenGetter() {
      return 'frozen-getter';
    };
    const laterFrozenFn = function laterFrozen(this: unknown) {
      return this;
    };

    Object.defineProperties(rawGlobal, {
      atob: {
        configurable: false,
        enumerable: true,
        writable: false,
        value: frozenDataFn,
      },
      btoa: {
        configurable: false,
        enumerable: true,
        get: () => frozenGetterFn,
      },
      alert: {
        configurable: true,
        enumerable: true,
        writable: true,
        value: laterFrozenFn,
      },
    });

    const membrane = new Membrane(rawGlobal as unknown as WindowProxy, {});
    const proxy = membrane.globalThisView as unknown as Record<string, unknown>;

    // Frozen non-configurable data and readonly-getter native globals return directly without rebinding.
    expect(proxy.atob).toBe(frozenDataFn);
    expect(proxy.btoa).toBe(frozenGetterFn);

    // Configurable native global function is rebound before host freezes it.
    const reboundAlert = proxy.alert as () => unknown;
    expect(reboundAlert).not.toBe(laterFrozenFn);
    expect(reboundAlert()).toBe(rawGlobal);

    // After the host externally freezes the property, the membrane must immediately return the raw function
    // (never return a stale rebound wrapper from a cached `false` in isPropertyFrozen).
    Object.defineProperty(rawGlobal, 'alert', {
      configurable: false,
      enumerable: true,
      writable: false,
      value: laterFrozenFn,
    });
    expect(proxy.alert).toBe(laterFrozenFn);
  });

  it('notifies modification listeners safely and isolates throwing listeners', () => {
    const host = {} as unknown as WindowProxy;
    const membrane = new Membrane(host, {});
    const proxy = membrane.globalThisView as unknown as Record<string, unknown>;

    // Zero-listener fast path should not interfere with writes or modifications tracking.
    proxy.beforeSubscribe = 1;
    expect(proxy.beforeSubscribe).toBe(1);
    expect(membrane.modifications.has('beforeSubscribe')).toBe(true);

    const seen: PropertyKey[] = [];
    const unsubscribeThrowing = membrane.onModification(() => {
      throw new Error('listener boom');
    });
    const unsubscribeCollector = membrane.onModification((p) => {
      seen.push(p);
    });

    proxy.afterSubscribe = 2;
    delete proxy.afterSubscribe;
    expect(seen).toEqual(['afterSubscribe', 'afterSubscribe']);

    unsubscribeThrowing();
    unsubscribeCollector();

    proxy.afterUnsubscribe = 3;
    expect(seen).toEqual(['afterSubscribe', 'afterSubscribe']);
  });

  it('does not rebind user functions overriding native global names to the host window', () => {
    const nativeOpen = function nativeOpen(this: unknown) {
      return this;
    };
    const host: Record<string, unknown> = { open: nativeOpen };
    const membrane = new Membrane(host as unknown as WindowProxy, {});
    const proxy = membrane.globalThisView as unknown as Record<string, unknown>;

    // Unoverridden native global function binds to the host window when invoked on the proxy,
    // while still honoring an explicit custom `this`.
    expect((proxy.open as () => unknown)()).toBe(host);
    const customHost = { tag: 'custom-host' };
    expect((proxy.open as () => unknown).call(customHost)).toBe(customHost);

    // Overriding a native global name with a user function keeps `this` on the sandbox proxy
    // (no leak onto the host window) and preserves referential equality + explicit `this`.
    const appOpen = function appOpen(this: Record<string, unknown>, value: string) {
      this.openedValue = value;
      return this;
    };
    proxy.open = appOpen;
    expect(proxy.open).toBe(appOpen);

    const invokedThis = (proxy.open as (v: string) => unknown)('from-proxy');
    expect(invokedThis).toBe(proxy);
    expect(proxy.openedValue).toBe('from-proxy');
    expect(host.openedValue).toBeUndefined();

    const customObj: Record<string, unknown> = {};
    expect((proxy.open as (v: string) => unknown).call(customObj, 'from-call')).toBe(customObj);
    expect(customObj.openedValue).toBe('from-call');

    // Restoring the original host native function onto the sandbox target (e.g. patcher free())
    // must still rebind it to the host window to avoid Illegal invocation.
    proxy.open = nativeOpen;
    expect((proxy.open as () => unknown)()).toBe(host);
  });
});
