import { afterEach, describe, expect, it, vi } from 'vitest';
import patchHistoryListener from '../historyListener';

describe('historyListener patcher', () => {
  afterEach(() => {
    delete window.g_history;
  });

  it('handles double unListen without dropping unrelated listeners and restores out-of-LIFO concurrent unmounts', () => {
    const active = new Set<() => void>();
    const rawListen = vi.fn((listener: () => void) => {
      active.add(listener);
      return () => {
        active.delete(listener);
      };
    });
    window.g_history = { listen: rawListen };

    const freeA = patchHistoryListener();
    const fnA1 = vi.fn();
    const fnA2 = vi.fn();
    const unA1 = window.g_history.listen(fnA1);
    window.g_history.listen(fnA2);

    // Double unListen must not splice(-1, 1) and drop fnA2 from tracking
    unA1();
    unA1();

    const freeB = patchHistoryListener();
    const fnB = vi.fn();
    window.g_history.listen(fnB);

    // Out-of-LIFO: A unmounts before B; B's listener stays alive, A's fnA2 is removed
    freeA();
    expect(active.has(fnA1)).toBe(false);
    expect(active.has(fnA2)).toBe(false);
    expect(active.has(fnB)).toBe(true);
    expect(window.g_history.listen).not.toBe(rawListen);

    // When B unmounts, B's listener is removed and original rawListen is restored
    freeB();
    expect(active.size).toBe(0);
    expect(window.g_history.listen).toBe(rawListen);
  });
});
