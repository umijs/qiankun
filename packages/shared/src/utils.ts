/**
 * @author Kuitos
 * @since 2023-04-26
 */

// eslint-disable-next-line @typescript-eslint/unbound-method
export const { create, defineProperty, getOwnPropertyDescriptor, getOwnPropertyNames, freeze, keys } = Object;
export const hasOwnProperty = (caller: unknown, p: PropertyKey) => Object.prototype.hasOwnProperty.call(caller, p);

export class Deferred<T> {
  promise: Promise<T>;

  #status: 'pending' | 'fulfilled' | 'rejected' = 'pending';

  resolve!: (value: T | PromiseLike<T>) => void;

  reject!: (reason?: unknown) => void;

  constructor() {
    this.promise = new Promise<T>((resolve, reject) => {
      // First settle wins, like the native promise capability — without the guard a late call
      // would be a no-op on the promise yet still flip #status away from the real outcome.
      this.resolve = (value) => {
        if (this.#status !== 'pending') return;
        this.#status = 'fulfilled';
        resolve(value);
      };
      this.reject = (reason) => {
        if (this.#status !== 'pending') return;
        this.#status = 'rejected';
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Match the native Promise reject contract, which permits consumers to propagate arbitrary reasons unchanged.
        reject(reason);
      };
    });
  }

  isSettled(): boolean {
    return this.#status !== 'pending';
  }
}

export async function waitUntilSettled(promise: Promise<void>): Promise<void> {
  try {
    await promise;
  } catch (e) {
    if (process.env.NODE_ENV === 'development') {
      console.warn('waitUntilSettled error', e);
    }
  }
}

export function resolveUrl(uri: string, baseURI: string): string {
  // should not handle an entire url especially protocol-relative url, e.g. //example.com/foo.js
  // otherwise it may occur that the user previously stored the script src as //example.com/foo.js,
  // resulting in a conversion to http://example.com/foo.js which does not match the original stored key.
  if (uri.startsWith('//') || uri.startsWith('http://') || uri.startsWith('https://')) {
    return uri;
  }

  const publicPath = new URL(baseURI, window.location.href);
  const entireUrl = new URL(uri, publicPath);
  return entireUrl.toString();
}

/**
 * Check if the running environment support qiankun 3.0
 *
 */
export function isRuntimeCompatible(): boolean {
  return (
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    typeof Proxy === 'function' &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    typeof TransformStream === 'function' &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    typeof URL === 'function' &&
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    typeof URL.createObjectURL === 'function'
  );
}
