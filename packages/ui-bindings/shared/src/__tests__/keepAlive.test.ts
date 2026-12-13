import { describe, expect, it, vi } from 'vitest';
import {
  createKeepAlivePool,
  DEFAULT_KEEP_ALIVE_MAX,
  evictMicroApp,
  type MicroAppType,
  omitSharedProps,
  resumeMicroApp,
} from '../index';

describe('KeepAlivePool', () => {
  it('defaults to max 4 and evicts least-recently-used paused entries while keeping active ones', () => {
    const pool = createKeepAlivePool();
    expect(pool.max).toBe(DEFAULT_KEEP_ALIVE_MAX);
    expect(DEFAULT_KEEP_ALIVE_MAX).toBe(4);

    const evicted: string[] = [];
    const tokens = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      name,
      token: Symbol(name),
      evict: vi.fn(() => {
        evicted.push(name);
      }),
    }));

    // Register and pause a, b, c, d (fills cap=4).
    for (const item of tokens.slice(0, 4)) {
      pool.register(item.token, { active: true, evict: item.evict });
      pool.markPaused(item.token);
    }
    expect(pool.size).toBe(4);
    expect(evicted).toEqual([]);

    // Touch 'a' so 'b' becomes the LRU paused entry.
    pool.markActive(tokens[0].token);
    pool.markPaused(tokens[0].token);

    // Activating 'e' exceeds cap=4 -> 'b' is evicted.
    pool.register(tokens[4].token, { active: true, evict: tokens[4].evict });
    pool.markActive(tokens[4].token);

    expect(evicted).toEqual(['b']);
    expect(pool.size).toBe(4);
  });

  it('strips keep-alive component props from forwarded micro-app props', () => {
    const pool = createKeepAlivePool(2);
    const forwarded = omitSharedProps({
      name: 'app',
      entry: '//localhost:7100',
      keepAlive: true,
      active: false,
      keepAliveMax: 2,
      keepAlivePool: pool,
      theme: 'dark',
    } as Record<string, unknown>);

    expect(forwarded).toEqual({ theme: 'dark' });
  });

  it('keeps _paused aligned with core when resume() hook rejects and always unloads on eviction even if unmount() throws', async () => {
    const app = {
      _paused: true,
      getStatus: () => 'MOUNTED',
      mountPromise: Promise.resolve(null),
      resume: vi.fn(() => Promise.reject(new Error('resume hook boom'))),
      unmount: vi.fn(() => Promise.reject(new Error('unmount hook boom'))),
      unload: vi.fn(() => Promise.resolve()),
    } as unknown as MicroAppType;

    await expect(resumeMicroApp(app)).rejects.toThrow('resume hook boom');
    // Core unpaused before invoking the app resume hook, so _paused must remain false.
    expect(app._paused).toBe(false);

    await expect(evictMicroApp(app)).rejects.toThrow('unmount hook boom');
    expect(app.unload).toHaveBeenCalledTimes(1);
  });
});
