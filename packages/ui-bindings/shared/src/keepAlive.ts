export const DEFAULT_KEEP_ALIVE_MAX = 4;

export interface KeepAlivePoolEntry {
  active: boolean;
  evict: () => Promise<void> | void;
}

export interface KeepAlivePool {
  readonly size: number;
  readonly max: number;
  register(token: symbol, entry: KeepAlivePoolEntry): void;
  markActive(token: symbol, maxOverride?: number): void;
  markPaused(token: symbol, maxOverride?: number): void;
  unregister(token: symbol): void;
}

function normalizeLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_KEEP_ALIVE_MAX;
  return Math.max(0, Math.floor(limit));
}

/**
 * Bounded LRU pool coordinating kept-alive `<MicroApp keepAlive />` instances.
 *
 * Active entries are never evicted; when total tracked entries exceed the configured limit,
 * the least-recently-used paused entries are evicted in order (`unmount() + unload()`).
 */
export function createKeepAlivePool(max = DEFAULT_KEEP_ALIVE_MAX): KeepAlivePool {
  const defaultMax = normalizeLimit(max);
  const entries = new Map<symbol, KeepAlivePoolEntry>();

  const touch = (token: symbol, entry: KeepAlivePoolEntry): void => {
    entries.delete(token);
    entries.set(token, entry);
  };

  const evictOverflow = (limit: number): void => {
    const cap = normalizeLimit(limit);
    while (entries.size > cap) {
      let victimToken: symbol | undefined;
      let victimEntry: KeepAlivePoolEntry | undefined;
      for (const [token, entry] of entries) {
        if (!entry.active) {
          victimToken = token;
          victimEntry = entry;
          break;
        }
      }
      if (!victimToken || !victimEntry) break;
      entries.delete(victimToken);
      void Promise.resolve(victimEntry.evict()).catch((error: unknown) => {
        console.error('[@qiankunjs/ui-shared] Failed to evict keep-alive microApp:', error);
      });
    }
  };

  return {
    get size() {
      return entries.size;
    },
    get max() {
      return defaultMax;
    },
    register(token, entry) {
      touch(token, entry);
    },
    markActive(token, maxOverride) {
      const entry = entries.get(token);
      if (entry) {
        entry.active = true;
        touch(token, entry);
      }
      evictOverflow(maxOverride ?? defaultMax);
    },
    markPaused(token, maxOverride) {
      const entry = entries.get(token);
      if (entry) {
        entry.active = false;
        touch(token, entry);
      }
      evictOverflow(maxOverride ?? defaultMax);
    },
    unregister(token) {
      entries.delete(token);
    },
  };
}

export const defaultKeepAlivePool: KeepAlivePool = createKeepAlivePool();
