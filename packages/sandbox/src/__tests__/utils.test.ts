// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { rebindTarget2Fn } from '../core/utils';
import { isConstructable, isPropertyFrozen } from '../utils';

describe('isPropertyFrozen', () => {
  it('does not collide with Object.prototype keys such as toString or constructor', () => {
    const target: Record<string, unknown> = { regular: 1 };

    expect(isPropertyFrozen(target, 'toString')).toBe(false);
    expect(isPropertyFrozen(target, 'constructor')).toBe(false);
    expect(isPropertyFrozen(target, 'valueOf')).toBe(false);
    expect(isPropertyFrozen(target, 'hasOwnProperty')).toBe(false);
  });

  it('never caches false so externally frozen host properties are detected immediately', () => {
    const fn = () => 'ok';
    const host: Record<string, unknown> = { alert: fn };

    expect(isPropertyFrozen(host, 'alert')).toBe(false);

    Object.defineProperty(host, 'alert', {
      configurable: false,
      enumerable: true,
      writable: false,
      value: fn,
    });

    expect(isPropertyFrozen(host, 'alert')).toBe(true);
    // Repeated lookup hits the cached `true` entry.
    expect(isPropertyFrozen(host, 'alert')).toBe(true);
  });

  it('distinguishes frozen data/readonly-getter descriptors from mutable non-configurable ones', () => {
    const host: Record<string, unknown> = {};
    let current = 1;
    Object.defineProperties(host, {
      frozenData: { configurable: false, writable: false, value: () => 'data' },
      frozenGetter: { configurable: false, get: () => () => 'getter' },
      writableNonConfigurable: { configurable: false, writable: true, value: () => 'writable' },
      readWriteAccessor: {
        configurable: false,
        get: () => current,
        set: (v: number) => {
          current = v;
        },
      },
    });

    expect(isPropertyFrozen(host, 'frozenData')).toBe(true);
    expect(isPropertyFrozen(host, 'frozenGetter')).toBe(true);
    expect(isPropertyFrozen(host, 'writableNonConfigurable')).toBe(false);
    expect(isPropertyFrozen(host, 'readWriteAccessor')).toBe(false);
  });
});

describe('isConstructable', () => {
  it('uses the cached regex true shortcut for classes and capitalized constructors without re-scanning prototype', () => {
    class MyWidget {}
    function CapitalCtor() {}
    CapitalCtor.prototype.method = () => {};

    expect(isConstructable(MyWidget)).toBe(true);
    expect(isConstructable(CapitalCtor)).toBe(true);

    const spy = vi.spyOn(Object, 'getOwnPropertyNames');
    try {
      expect(isConstructable(MyWidget)).toBe(true);
      expect(isConstructable(CapitalCtor)).toBe(true);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps dynamic prototype checks accurate even when the prototype slot itself is non-writable', () => {
    function dynamicCtor() {}
    // Even if `prototype` cannot be reassigned, properties on the prototype object remain mutable.
    Object.defineProperty(dynamicCtor, 'prototype', {
      value: { constructor: dynamicCtor },
      writable: false,
      configurable: false,
    });

    expect(isConstructable(dynamicCtor)).toBe(false);

    (dynamicCtor.prototype as Record<string, unknown>).render = () => 'rendered';
    expect(isConstructable(dynamicCtor)).toBe(true);

    // Mutating constructor breaks the prototype-methods heuristic.
    (dynamicCtor.prototype as Record<string, unknown>).constructor = Object;
    expect(isConstructable(dynamicCtor)).toBe(false);

    (dynamicCtor.prototype as Record<string, unknown>).constructor = dynamicCtor;
    expect(isConstructable(dynamicCtor)).toBe(true);

    delete (dynamicCtor.prototype as Record<string, unknown>).render;
    expect(isConstructable(dynamicCtor)).toBe(false);
  });
});

describe('rebindTarget2Fn', () => {
  it('returns non-function values directly', () => {
    const target = {};
    const receiver = {};
    const obj = { a: 1 };

    expect(rebindTarget2Fn(target, null, receiver)).toBeNull();
    expect(rebindTarget2Fn(target, undefined, receiver)).toBeUndefined();
    expect(rebindTarget2Fn(target, 42, receiver)).toBe(42);
    expect(rebindTarget2Fn(target, obj, receiver)).toBe(obj);
  });

  it('isolates cached bound functions by (target, receiver, fn) across sandboxes and targets', () => {
    const nativeTarget = { name: 'native' };
    const customTarget = { name: 'custom' };
    const receiverA = { name: 'sandboxA' };
    const receiverB = { name: 'sandboxB' };

    // Use a prototype-less function (matching native methods like setTimeout/atob/fetch).
    const nativeLikeMethod = {
      invoke(this: unknown, ...args: unknown[]) {
        return { self: this, args };
      },
    }.invoke;

    expect(nativeLikeMethod.prototype).toBeUndefined();

    const boundA = rebindTarget2Fn(nativeTarget, nativeLikeMethod, receiverA);
    const boundA2 = rebindTarget2Fn(nativeTarget, nativeLikeMethod, receiverA);
    const boundB = rebindTarget2Fn(nativeTarget, nativeLikeMethod, receiverB);
    const boundCustomA = rebindTarget2Fn(customTarget, nativeLikeMethod, receiverA);

    expect(boundA).toBe(boundA2);
    expect(boundA).not.toBe(boundB);
    expect(boundA).not.toBe(boundCustomA);

    // receiverA substitutes only receiverA (not receiverB) with nativeTarget.
    expect(boundA(receiverA, receiverB)).toEqual({ self: nativeTarget, args: [nativeTarget, receiverB] });
    // receiverB substitutes only receiverB (not receiverA) with nativeTarget.
    expect(boundB(receiverA, receiverB)).toEqual({ self: nativeTarget, args: [receiverA, nativeTarget] });
    // customTarget binds `this` and substitutes receiverA with customTarget.
    expect(boundCustomA(receiverA)).toEqual({ self: customTarget, args: [customTarget] });
  });

  it('preserves length === 0 and handles 0, 1, 2, and 3+ arguments accurately', () => {
    const target = { tag: 'target' };
    const receiver = { tag: 'receiver' };
    const spy = function inspect(this: unknown, ...args: unknown[]) {
      return { self: this, argc: args.length, args };
    };

    const bound = rebindTarget2Fn(target, spy, receiver);
    expect(bound.length).toBe(0);

    expect(bound()).toEqual({ self: target, argc: 0, args: [] });
    expect(bound(receiver)).toEqual({ self: target, argc: 1, args: [target] });
    expect(bound('x')).toEqual({ self: target, argc: 1, args: ['x'] });
    expect(bound(receiver, 'y')).toEqual({ self: target, argc: 2, args: [target, 'y'] });
    expect(bound('x', receiver)).toEqual({ self: target, argc: 2, args: ['x', target] });
    expect(bound('a', receiver, 'c', receiver)).toEqual({
      self: target,
      argc: 4,
      args: ['a', target, 'c', target],
    });
  });

  it('ignores own .call and .apply properties shadowing Function.prototype methods', () => {
    const target = { id: 'host' };
    const receiver = { id: 'proxy' };
    const fn = function shadowed(this: unknown, ...args: unknown[]) {
      return { self: this, args };
    };
    Object.defineProperty(fn, 'call', {
      value: () => {
        throw new Error('own .call must not be invoked');
      },
      configurable: true,
    });
    Object.defineProperty(fn, 'apply', {
      value: () => {
        throw new Error('own .apply must not be invoked');
      },
      configurable: true,
    });

    const bound = rebindTarget2Fn(target, fn, receiver);
    expect(bound()).toEqual({ self: target, args: [] });
    expect(bound(receiver)).toEqual({ self: target, args: [target] });
    expect(bound(1, receiver)).toEqual({ self: target, args: [1, target] });
    expect(bound(1, 2, receiver, 4)).toEqual({ self: target, args: [1, 2, target, 4] });
  });

  it('respects dynamic fn.prototype mutations when deciding whether to rebind', () => {
    const target = { id: 'host' };
    const receiver = { id: 'proxy' };
    function maybeCtor(this: unknown) {
      return this;
    }

    const first = rebindTarget2Fn(target, maybeCtor, receiver);
    expect(first).not.toBe(maybeCtor);
    expect(first()).toBe(target);
    // Repeated call before prototype mutation hits the cache.
    expect(rebindTarget2Fn(target, maybeCtor, receiver)).toBe(first);

    // Adding a prototype method turns it into a constructable function: must return raw fn.
    (maybeCtor.prototype as Record<string, unknown>).run = () => 'ok';
    const whenConstructable = rebindTarget2Fn(target, maybeCtor, receiver);
    expect(whenConstructable).toBe(maybeCtor);

    // Removing the prototype method makes it non-constructable again: returns the cached bound wrapper.
    delete (maybeCtor.prototype as Record<string, unknown>).run;
    const afterDelete = rebindTarget2Fn(target, maybeCtor, receiver);
    expect(afterDelete).toBe(first);
  });

  it('binds nullish and receiver `this` to target while honoring explicit custom `this`', () => {
    const target = { tag: 'target' };
    const receiver = { tag: 'receiver' };
    const customThis = { tag: 'custom' };
    const inspect = function inspect(this: unknown, ...args: unknown[]) {
      return { self: this, args };
    };

    const bound = rebindTarget2Fn(target, inspect, receiver);

    expect(bound()).toEqual({ self: target, args: [] });
    expect(bound.call(null, 'a')).toEqual({ self: target, args: ['a'] });
    expect(bound.call(receiver, receiver)).toEqual({ self: target, args: [target] });
    expect(bound.call(customThis)).toEqual({ self: customThis, args: [] });
    expect(bound.call(customThis, 'x')).toEqual({ self: customThis, args: ['x'] });
    expect(bound.apply(customThis, ['x', receiver])).toEqual({ self: customThis, args: ['x', target] });
    expect(bound.apply(customThis, ['a', 'b', receiver])).toEqual({ self: customThis, args: ['a', 'b', target] });
  });
});
