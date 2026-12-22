/**
 * @author Kuitos
 * @since 2023-11-15
 */
import { defineProperty, getOwnPropertyDescriptor, getOwnPropertyNames, hasOwnProperty } from '@qiankunjs/shared';
import { isBoundedFunction, isCallable, isConstructable } from '../utils';

/* eslint-disable @typescript-eslint/unbound-method */
const fnCall = Function.prototype.call;
const fnApply = Function.prototype.apply;
/* eslint-enable @typescript-eslint/unbound-method */

const isWeakKey = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

const functionBoundedValueMap = new WeakMap<object, WeakMap<object, WeakMap<CallableFunction, CallableFunction>>>();

export function rebindTarget2Fn<T>(target: unknown, fn: T, receiver: unknown): T {
  if (typeof fn !== 'function') {
    return fn;
  }

  const typedValue = fn as CallableFunction;
  const cacheTarget = isWeakKey(target) ? target : undefined;
  const receiverKey = cacheTarget ? (isWeakKey(receiver) ? receiver : cacheTarget) : undefined;
  const hasPrototype = Boolean(typedValue.prototype);

  // Functions without a prototype (e.g. native methods like setTimeout/atob/fetch/createTextNode)
  // cannot become constructable via prototype mutations, so a cache hit can skip isConstructable.
  if (!hasPrototype && cacheTarget && receiverKey) {
    const cachedBoundFunction = functionBoundedValueMap.get(cacheTarget)?.get(receiverKey)?.get(typedValue);
    if (cachedBoundFunction) {
      return cachedBoundFunction as T;
    }
  }

  /*
    仅绑定 isCallable && !isBoundedFunction && !isConstructable 的函数对象，如 window.console、window.atob 这类，不然微应用中调用时会抛出 Illegal invocation 异常
    目前没有完美的检测方式，这里通过 prototype 中是否还有可枚举的拓展方法的方式来判断
    @warning 这里不要随意替换成别的判断方式，因为可能触发一些 edge case（比如在 lodash.isFunction 在 iframe 上下文中可能由于调用了 top window 对象触发的安全异常）
   */
  if (isCallable(fn) && !isBoundedFunction(fn) && !isConstructable(fn as CallableFunction)) {
    if (hasPrototype && cacheTarget && receiverKey) {
      const cachedBoundFunction = functionBoundedValueMap.get(cacheTarget)?.get(receiverKey)?.get(typedValue);
      if (cachedBoundFunction) {
        return cachedBoundFunction as T;
      }
    }

    /* eslint-disable prefer-rest-params */
    const boundValue = function proxyFunction(): unknown {
      const len = arguments.length;
      if (len === 0) return fnCall.call(typedValue, target);
      if (len === 1) {
        const a0: unknown = arguments[0];
        return fnCall.call(typedValue, target, a0 === receiver ? target : a0);
      }
      if (len === 2) {
        const a0: unknown = arguments[0];
        const a1: unknown = arguments[1];
        return fnCall.call(typedValue, target, a0 === receiver ? target : a0, a1 === receiver ? target : a1);
      }
      const args = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const arg: unknown = arguments[i];
        args[i] = arg === receiver ? target : arg;
      }
      return fnApply.call(typedValue, target, args);
    };
    /* eslint-enable prefer-rest-params */

    // some callable function has custom fields, we need to copy the own props to boundValue. such as moment function.
    getOwnPropertyNames(typedValue).forEach((key) => {
      // boundValue might be a proxy, we need to check the key whether exist in it
      if (!hasOwnProperty(boundValue, key)) {
        defineProperty(boundValue, key, getOwnPropertyDescriptor(typedValue, key)!);
      }
    });

    // copy prototype if bound function not have but target one have
    /* v8 ignore if -- proxyFunction always has an own prototype property */
    if (hasOwnProperty(typedValue, 'prototype') && !hasOwnProperty(boundValue, 'prototype')) {
      defineProperty(boundValue, 'prototype', {
        value: typedValue.prototype as unknown,
        enumerable: false,
        writable: true,
      });
    }

    // preserve custom/native toString behavior relied on by common isNative helpers
    if (typeof typedValue.toString === 'function') {
      const valueHasInstanceToString =
        hasOwnProperty(typedValue, 'toString') && !hasOwnProperty(boundValue, 'toString');
      const boundValueHasPrototypeToString = boundValue.toString === Function.prototype.toString;

      if (valueHasInstanceToString || boundValueHasPrototypeToString) {
        /* v8 ignore start -- getOwnPropertyNames copies own toString onto boundValue, so only Function.prototype.toString reaches here */
        const originToStringDescriptor = getOwnPropertyDescriptor(
          valueHasInstanceToString ? fn : Function.prototype,
          'toString',
        );

        Object.defineProperty(
          boundValue,
          'toString',
          Object.assign(
            {},
            originToStringDescriptor,
            originToStringDescriptor?.get ? null : { value: () => typedValue.toString() },
          ),
        );
        /* v8 ignore stop */
      }
    }

    /* v8 ignore else -- target is always an object in Membrane and documentView */
    if (cacheTarget && receiverKey) {
      let receiverMap = functionBoundedValueMap.get(cacheTarget);
      if (!receiverMap) {
        receiverMap = new WeakMap();
        functionBoundedValueMap.set(cacheTarget, receiverMap);
      }
      let fnMap = receiverMap.get(receiverKey);
      if (!fnMap) {
        fnMap = new WeakMap();
        receiverMap.set(receiverKey, fnMap);
      }
      fnMap.set(typedValue, boundValue);
    }
    return boundValue as T;
  }

  return fn;
}

/**
 * transform the array to a truthy object for better performance with in operator check later
 * @param array
 */
export function array2TruthyObject(array: string[]): Record<string, true> {
  return array.reduce(
    (obj, key) => {
      obj[key] = true;
      return obj;
    },
    // Notes that babel will transpile spread operator to Object.assign({}, ...args), which will keep the prototype of Object in merged object,
    // while this result used as Symbol.unscopables, it will make properties in Object.prototype always be escaped from proxy sandbox as unscopables check will look up prototype chain as well,
    // such as hasOwnProperty, toString, valueOf, etc.
    // so we should use Object.create(null) to create a pure object without prototype chain here.
    Object.create(null) as Record<string, true>,
  );
}
