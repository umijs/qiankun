/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSandbox } from '../index';
import { type IsolationPlugin } from '../../../patchers/types';

function createContainer(id = 'ka-container'): HTMLDivElement {
  const container = document.createElement('div');
  container.id = id;
  document.body.appendChild(container);
  return container;
}

describe('SandboxController keep-alive pause / resume', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    delete window.g_history;
  });

  it('enforces state machine idempotency and reverse-pause / forward-resume plugin ordering', async () => {
    const events: string[] = [];
    const pluginA: IsolationPlugin = {
      name: 'plugin-a',
      pause: () => events.push('pause:a'),
      resume: () => events.push('resume:a'),
    };
    const legacyPlugin: IsolationPlugin = {
      name: 'legacy-no-pause',
      mount: () => () => async () => {},
    };
    const pluginB: IsolationPlugin = {
      name: 'plugin-b',
      pause: () => events.push('pause:b'),
      resume: () => events.push('resume:b'),
    };

    const controller = createSandbox('order-app', { plugins: [pluginA, legacyPlugin, pluginB] });

    // Pause / resume before mount are safe no-ops.
    controller.pause();
    controller.resume();
    expect(events).toEqual([]);

    await controller.mount();

    // Resume when not paused is a no-op.
    controller.resume();
    expect(events).toEqual([]);

    // Pause runs in reverse installation order and is idempotent.
    controller.pause();
    controller.pause();
    expect(events).toEqual(['pause:b', 'pause:a']);

    // Resume runs in installation order and is idempotent.
    controller.resume();
    controller.resume();
    expect(events).toEqual(['pause:b', 'pause:a', 'resume:a', 'resume:b']);

    await controller.dispose();

    // Calls after dispose are safe no-ops.
    controller.pause();
    controller.resume();
    expect(events).toEqual(['pause:b', 'pause:a', 'resume:a', 'resume:b']);
  });

  it('suspends and resumes boot + mount setInterval and requestAnimationFrame without leaking during pause', async () => {
    vi.useFakeTimers();

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const origRaf = window.requestAnimationFrame;
    const origCancelRaf = window.cancelAnimationFrame;
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    window.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    const flushRaf = () => {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of pending) cb(performance.now());
    };

    try {
      const controller = createSandbox('timer-app');
      const g = controller.instance.globalThis as unknown as {
        setInterval: typeof window.setInterval;
        clearInterval: typeof window.clearInterval;
        requestAnimationFrame: typeof window.requestAnimationFrame;
        cancelAnimationFrame: typeof window.cancelAnimationFrame;
      };

      let bootTicks = 0;
      let mountTicks = 0;
      let pausedTicks = 0;
      let clearedWhilePausedTicks = 0;
      let rafHits = 0;
      let pausedRafHits = 0;

      g.setInterval(() => {
        bootTicks += 1;
      }, 50);

      await controller.mount();

      g.setInterval(() => {
        mountTicks += 1;
      }, 50);
      g.requestAnimationFrame(() => {
        rafHits += 1;
      });

      vi.advanceTimersByTime(50);
      expect(bootTicks).toBe(1);
      expect(mountTicks).toBe(1);

      // Pause cancels pending rAF and suspends both boot + mount intervals.
      controller.pause();
      expect(rafQueue.size).toBe(0);

      // Timers and rAFs registered while paused must NOT execute during pause.
      g.setInterval(() => {
        pausedTicks += 1;
      }, 50);
      const clearedId = g.setInterval(() => {
        clearedWhilePausedTicks += 1;
      }, 50);
      g.clearInterval(clearedId);
      g.requestAnimationFrame(() => {
        pausedRafHits += 1;
      });

      vi.advanceTimersByTime(250);
      flushRaf();
      expect(bootTicks).toBe(1);
      expect(mountTicks).toBe(1);
      expect(pausedTicks).toBe(0);
      expect(clearedWhilePausedTicks).toBe(0);
      expect(rafHits).toBe(0);
      expect(pausedRafHits).toBe(0);

      // Resume restores active intervals and pending rAFs (excluding cleared ones).
      controller.resume();
      vi.advanceTimersByTime(50);
      flushRaf();
      expect(bootTicks).toBe(2);
      expect(mountTicks).toBe(2);
      expect(pausedTicks).toBe(1);
      expect(clearedWhilePausedTicks).toBe(0);
      expect(rafHits).toBe(1);
      expect(pausedRafHits).toBe(1);

      // Unmount directly from paused state drops mount timers and detaches boot timers cleanly.
      controller.pause();
      await controller.unmount();
      vi.advanceTimersByTime(200);
      expect(bootTicks).toBe(2);
      expect(mountTicks).toBe(2);
      expect(pausedTicks).toBe(1);

      // Warm remount restores boot timers and accepts pause/resume again.
      await controller.mount();
      vi.advanceTimersByTime(50);
      expect(bootTicks).toBe(3);
      expect(mountTicks).toBe(2);

      controller.pause();
      await controller.dispose();
      vi.advanceTimersByTime(200);
      expect(bootTicks).toBe(3);
    } finally {
      window.requestAnimationFrame = origRaf;
      window.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('suspends and resumes window + document listeners in order and skips removed/aborted/once ones', async () => {
    const container = createContainer();
    const controller = createSandbox('listener-app', { container });
    const g = controller.instance.globalThis as unknown as {
      addEventListener: typeof window.addEventListener;
      removeEventListener: typeof window.removeEventListener;
      document: Document;
    };

    const hits: string[] = [];
    const bootWin = () => hits.push('boot:win');
    const mountWin = () => hits.push('mount:win');
    const removedWhilePaused = () => hits.push('removed');
    const abortedWhilePaused = () => hits.push('aborted');
    const consumedOnce = () => hits.push('once');
    const addedWhilePaused = () => hits.push('added-paused');
    const docMount = () => hits.push('mount:doc');

    const abortCtrl = new AbortController();

    g.addEventListener('ka-test', bootWin);
    await controller.mount();
    g.addEventListener('ka-test', mountWin);
    g.addEventListener('ka-test', removedWhilePaused);
    g.addEventListener('ka-test', abortedWhilePaused, { signal: abortCtrl.signal });
    g.addEventListener('ka-test', consumedOnce, { once: true });
    g.document.addEventListener('ka-doc', docMount);

    // Consume the once listener before pause.
    window.dispatchEvent(new CustomEvent('ka-test'));
    document.dispatchEvent(new CustomEvent('ka-doc'));
    expect(hits).toEqual(['boot:win', 'mount:win', 'removed', 'aborted', 'once', 'mount:doc']);
    hits.length = 0;

    controller.pause();

    // Mutate registrations while paused.
    g.removeEventListener('ka-test', removedWhilePaused);
    abortCtrl.abort();
    g.addEventListener('ka-test', addedWhilePaused);

    // Nothing fires while paused.
    window.dispatchEvent(new CustomEvent('ka-test'));
    document.dispatchEvent(new CustomEvent('ka-doc'));
    expect(hits).toEqual([]);

    // Resume replays surviving listeners in original order, excluding removed/aborted/consumed-once.
    controller.resume();
    window.dispatchEvent(new CustomEvent('ka-test'));
    document.dispatchEvent(new CustomEvent('ka-doc'));
    expect(hits).toEqual(['boot:win', 'mount:win', 'added-paused', 'mount:doc']);
    hits.length = 0;

    // Unmount directly from paused state leaves no live listeners.
    controller.pause();
    await controller.unmount();
    window.dispatchEvent(new CustomEvent('ka-test'));
    document.dispatchEvent(new CustomEvent('ka-doc'));
    expect(hits).toEqual([]);

    await controller.dispose();
  });

  it('suppresses g_history listener callbacks while paused and restores them on resume', async () => {
    const callbacks = new Set<(loc: string) => void>();
    window.g_history = {
      listen: (cb) => {
        callbacks.add(cb as (loc: string) => void);
        return () => {
          callbacks.delete(cb as (loc: string) => void);
        };
      },
    };

    const controller = createSandbox('history-app');
    await controller.mount();

    const seen: string[] = [];
    window.g_history.listen(((loc: string) => {
      seen.push(loc);
    }) as () => void);

    for (const cb of callbacks) cb('/one');
    expect(seen).toEqual(['/one']);

    controller.pause();
    for (const cb of callbacks) cb('/two');
    expect(seen).toEqual(['/one']);

    controller.resume();
    for (const cb of callbacks) cb('/three');
    expect(seen).toEqual(['/one', '/three']);

    controller.pause();
    await controller.dispose();
    expect(callbacks.size).toBe(0);
  });

  it('snapshots sheet.disabled before pausing, never re-enables pre-disabled sheets, and disables dynamic styles inserted while paused', async () => {
    const container = createContainer();
    const controller = createSandbox('style-app', { container });
    await controller.mount();

    const activeStyle = document.createElement('style');
    activeStyle.textContent = '.a { color: red; }';
    container.appendChild(activeStyle);

    const preDisabledStyle = document.createElement('style');
    preDisabledStyle.textContent = '.b { color: blue; }';
    container.appendChild(preDisabledStyle);
    preDisabledStyle.sheet!.disabled = true;

    expect(activeStyle.sheet!.disabled).toBe(false);
    expect(preDisabledStyle.sheet!.disabled).toBe(true);

    controller.pause();
    expect(activeStyle.sheet!.disabled).toBe(true);
    expect(preDisabledStyle.sheet!.disabled).toBe(true);

    // Dynamically insert a new style through the sandboxed document.head while paused.
    const sandboxDoc = (controller.instance.globalThis as unknown as { document: Document }).document;
    const dynamicStyle = sandboxDoc.createElement('style');
    dynamicStyle.textContent = '.c { color: green; }';
    sandboxDoc.head.appendChild(dynamicStyle);
    expect(dynamicStyle.sheet!.disabled).toBe(true);

    // Resume restores activeStyle and dynamicStyle, while keeping preDisabledStyle disabled.
    controller.resume();
    expect(activeStyle.sheet!.disabled).toBe(false);
    expect(dynamicStyle.sheet!.disabled).toBe(false);
    expect(preDisabledStyle.sheet!.disabled).toBe(true);

    // Direct unmount from paused state must NOT re-enable disabled sheets before teardown.
    controller.pause();
    expect(activeStyle.sheet!.disabled).toBe(true);
    await controller.unmount();
    expect(activeStyle.sheet!.disabled).toBe(true);

    await controller.dispose();
  });

  it('restores <link disabled> on resume after mid-pause load and on unmount before warm remount', async () => {
    const container = createContainer('link-ka-container');
    const controller = createSandbox('link-style-app', {
      container,
      fetch: async () => new Response('', { status: 200, headers: { 'content-type': 'text/css' } }),
    });
    await controller.mount();

    const sandboxDoc = (controller.instance.globalThis as unknown as { document: Document }).document;

    // Simulate an unloaded <link rel="stylesheet"> (sheet === null at pause time).
    const link = sandboxDoc.createElement('link');
    link.rel = 'stylesheet';
    link.disabled = false;
    let fakeSheet: { disabled: boolean } | null = null;
    Object.defineProperty(link, 'sheet', {
      configurable: true,
      get: () => fakeSheet,
    });
    sandboxDoc.head.appendChild(link);
    expect(link.disabled).toBe(false);

    // Pause while sheet is still null -> link.disabled is set to true.
    controller.pause();
    expect(link.disabled).toBe(true);

    // Link finishes loading during pause -> sheet becomes available and load fires.
    fakeSheet = { disabled: true };
    link.dispatchEvent(new Event('load'));
    expect(fakeSheet.disabled).toBe(true);

    // Resume must restore BOTH link.disabled and sheet.disabled (no stale <link disabled>).
    controller.resume();
    expect(link.disabled).toBe(false);
    expect(fakeSheet.disabled).toBe(false);

    // Pause again while unloaded, then unmount directly -> link.disabled restored so warm remount
    // cloneNode(true) does not inherit a synthetic disabled attribute.
    fakeSheet = null;
    controller.pause();
    expect(link.disabled).toBe(true);
    await controller.unmount();
    expect(link.disabled).toBe(false);

    await controller.dispose();
  });
});
