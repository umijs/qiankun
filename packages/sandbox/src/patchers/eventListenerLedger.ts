/**
 * Shared dual-layer EventTarget listener ledger for window and document isolation.
 *
 * Bootstrap registrations (before first mount) detach on unmount and re-attach on warm
 * remount. Each mount owns a fresh Set whose identity is the generation token; mount
 * effects are permanently dropped on unmount or rollback.
 */

/* eslint-disable @typescript-eslint/unbound-method */
const fnCall = Function.prototype.call;
/* eslint-enable @typescript-eslint/unbound-method */

export interface EventListenerLedgerOptions {
  addEventListener: EventTarget['addEventListener'];
  removeEventListener: EventTarget['removeEventListener'];
}

export interface EventListenerLedger {
  readonly addEventListener: EventTarget['addEventListener'];
  readonly removeEventListener: EventTarget['removeEventListener'];
  enterMount(): () => void;
  detachBootstrap(): void;
  reattachBootstrap(): void;
  pause(): void;
  resume(): void;
  dispose(): void;
}

type Fn = EventListenerOrEventListenerObject;
type Bucket = Map<Fn, Entry>;
type NormalizedOptions = AddEventListenerOptions & { capture: boolean };

interface Entry {
  type: string;
  fn: Fn;
  opts: NormalizedOptions;
  owner: Set<Entry>;
  wrapped: EventListener;
  abort?: () => void;
  attached: boolean;
}

const noop = () => {};

function normalizeOptions(raw?: boolean | AddEventListenerOptions | null): NormalizedOptions {
  if (typeof raw !== 'object' || raw === null) return { capture: Boolean(raw) };
  const { capture, once, passive, signal } = raw;
  const opts: NormalizedOptions = { capture: Boolean(capture) };
  if (once) opts.once = true;
  if (passive !== undefined) opts.passive = Boolean(passive);
  if (signal !== undefined) opts.signal = signal;
  return opts;
}

const normalizeCapture = (raw?: boolean | EventListenerOptions | null): boolean =>
  typeof raw === 'object' && raw !== null ? Boolean(raw.capture) : Boolean(raw);

export function createEventListenerLedger(nativeTarget: EventListenerLedgerOptions): EventListenerLedger {
  const { addEventListener: rawAdd, removeEventListener: rawRemove } = nativeTarget;
  const byCapture: [Map<string, Bucket>, Map<string, Bucket>] = [new Map<string, Bucket>(), new Map<string, Bucket>()];
  const boot = new Set<Entry>();
  let accepting: Set<Entry> | undefined = boot;
  let bootAttached = true;
  let paused = false;
  let disposed = false;

  const getAccepting = () => accepting;
  const lookup = (type: string, fn: Fn, capture: boolean) => byCapture[capture ? 1 : 0].get(type)?.get(fn);

  const put = (e: Entry) => {
    const map = byCapture[e.opts.capture ? 1 : 0];
    let bucket = map.get(e.type);
    if (!bucket) map.set(e.type, (bucket = new Map<Fn, Entry>()));
    bucket.set(e.fn, e);
  };

  const erase = (e: Entry) => {
    const map = byCapture[e.opts.capture ? 1 : 0];
    const bucket = map.get(e.type);
    if (bucket?.get(e.fn) !== e) return;
    bucket.delete(e.fn);
    if (bucket.size === 0) map.delete(e.type);
  };

  const detach = (e: Entry) => {
    if (!e.attached) return;
    e.attached = false;
    rawRemove(e.type, e.wrapped, e.opts.capture);
  };

  const drop = (e: Entry) => {
    if (!e.owner.delete(e)) return;
    erase(e);
    const { abort } = e;
    e.abort = undefined;
    try {
      if (abort) e.opts.signal?.removeEventListener('abort', abort);
    } finally {
      detach(e);
    }
  };

  const attach = (e: Entry) => {
    if (e.opts.signal?.aborted) {
      drop(e);
      return;
    }
    if (e.attached) return;
    rawAdd(e.type, e.wrapped, e.opts);
    e.attached = true;
  };

  const retireMount = () => {
    const prev = accepting;
    accepting = undefined;
    if (prev && prev !== boot) {
      for (const e of prev) drop(e);
    }
  };

  const addEventListener: EventTarget['addEventListener'] = (type, rawListener, rawOptions) => {
    const candidate: unknown = rawListener;
    if (candidate == null) return;
    if (typeof candidate !== 'function' && typeof candidate !== 'object') {
      throw new TypeError("Failed to execute 'addEventListener': parameter 2 is not of type 'Object'.");
    }
    if (!accepting) return;

    const eventType = String(type);
    const opts = normalizeOptions(rawOptions);
    const owner = getAccepting();
    if (!owner || opts.signal?.aborted) return;

    const fn = rawListener as Fn;
    const existing = lookup(eventType, fn, opts.capture);
    if (existing) {
      if (!existing.opts.signal?.aborted) return;
      drop(existing);
    }

    const e: Entry = {
      type: eventType,
      fn,
      opts,
      owner,
      attached: false,
      wrapped(this: EventTarget, event: Event) {
        if (!e.attached || opts.signal?.aborted) return;
        if (opts.once) {
          e.attached = false;
          drop(e);
          rawRemove(eventType, e.wrapped, opts.capture);
        }
        if (typeof fn === 'function') fnCall.call(fn, this, event);
        else fn.handleEvent(event);
      },
    };

    if (!paused) {
      attach(e);
      if (!e.attached) return;
    }
    owner.add(e);
    put(e);

    if (opts.signal) {
      const onAbort = () => drop(e);
      e.abort = onAbort;
      try {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      } catch (error) {
        e.abort = undefined;
        drop(e);
        throw error;
      }
    }
  };

  const removeEventListener: EventTarget['removeEventListener'] = (type, rawListener, rawOptions) => {
    const candidate: unknown = rawListener;
    if (candidate == null || (typeof candidate !== 'function' && typeof candidate !== 'object')) return;
    const entry = lookup(String(type), rawListener as Fn, normalizeCapture(rawOptions));
    if (entry) drop(entry);
  };

  return {
    addEventListener,
    removeEventListener,
    enterMount() {
      if (disposed) return noop;
      paused = false;
      retireMount();
      const mine = new Set<Entry>();
      accepting = mine;
      return () => {
        if (accepting === mine) retireMount();
      };
    },
    detachBootstrap() {
      if (accepting === boot) accepting = undefined;
      bootAttached = false;
      paused = false;
      for (const e of boot) {
        if (e.opts.signal?.aborted) drop(e);
        else detach(e);
      }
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
      for (const e of boot) {
        if (e.opts.signal?.aborted) drop(e);
        else detach(e);
      }
      if (accepting && accepting !== boot) {
        for (const e of accepting) {
          if (e.opts.signal?.aborted) drop(e);
          else detach(e);
        }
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
