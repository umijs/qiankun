/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppOrParcelStatus } from '@qiankunjs/single-spa';
import { loadMicroApp, unloadMicroApp } from '../loadMicroApp';
import {
  cleanupKeepAliveContainer,
  pauseKeepAliveContainer,
  resumeKeepAliveContainer,
} from '../../core/keepAliveContainer';

vi.mock('../../core/loadApp', async () => {
  const actual = await vi.importActual<typeof import('../../core/loadApp')>('../../core/loadApp');
  return {
    ...actual,
    default: vi.fn(),
  };
});

import loadApp, { type KeepAliveParcelConfig, type ParcelConfigObjectGetter } from '../../core/loadApp';

const loadAppMock = vi.mocked(loadApp);

function createMockGetter(hooks: {
  name: string;
  events: string[];
  mountDelay?: Promise<void>;
  pauseDelay?: Promise<void>;
  onUpdate?: (props: Record<string, unknown>) => Promise<void>;
  onPause?: (props: Record<string, unknown>, container: HTMLElement) => void;
  onResume?: (props: Record<string, unknown>, container: HTMLElement) => void;
}): ParcelConfigObjectGetter {
  let occupies = false;
  const getter = ((mountContainer: HTMLElement): KeepAliveParcelConfig => {
    let paused = false;
    return {
      name: hooks.name,
      bootstrap: async () => {
        hooks.events.push(`bootstrap:${hooks.name}`);
      },
      mount: async () => {
        occupies = true;
        if (hooks.mountDelay) await hooks.mountDelay;
        hooks.events.push(`mount:${hooks.name}`);
      },
      unmount: async () => {
        hooks.events.push(`unmount:${hooks.name}`);
        if (paused) {
          paused = false;
          cleanupKeepAliveContainer(mountContainer);
        }
        occupies = false;
      },
      ...(hooks.onUpdate ? { update: hooks.onUpdate } : {}),
      pause: async (props) => {
        if (paused) return;
        if (hooks.pauseDelay) await hooks.pauseDelay;
        hooks.events.push(`pause:${hooks.name}`);
        hooks.onPause?.(props, mountContainer);
        paused = true;
        pauseKeepAliveContainer(mountContainer, hooks.name);
      },
      resume: async (props) => {
        if (!paused) return;
        paused = false;
        resumeKeepAliveContainer(mountContainer);
        hooks.events.push(`resume:${hooks.name}`);
        hooks.onResume?.(props, mountContainer);
      },
    };
  }) as ParcelConfigObjectGetter;

  return Object.defineProperties(getter, {
    loadPhaseSettled: { value: Promise.resolve() },
    dispose: {
      value: async () => {
        hooks.events.push(`dispose:${hooks.name}`);
        occupies = false;
      },
    },
    occupiesContainer: { get: () => occupies },
    loadPhaseOpen: { get: () => false },
  });
}

describe('loadMicroApp keep-alive pause / resume & container freezing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
  });

  afterEach(async () => {
    await unloadMicroApp('ka-app').catch(() => undefined);
    await unloadMicroApp('ka-iso').catch(() => undefined);
    document.body.innerHTML = '';
  });

  it('serializes pause/resume behind mount, forwards props, and stays idempotent', async () => {
    const events: string[] = [];
    let releaseMount!: () => void;
    const mountDelay = new Promise<void>((resolve) => {
      releaseMount = resolve;
    });
    const receivedProps: Array<Record<string, unknown>> = [];

    loadAppMock.mockResolvedValueOnce(
      createMockGetter({
        name: 'ka-app',
        events,
        mountDelay,
        onPause: (props) => receivedProps.push({ phase: 'pause', ...props }),
        onResume: (props) => receivedProps.push({ phase: 'resume', ...props }),
      }),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);

    const app = loadMicroApp({ name: 'ka-app', entry: '//localhost:7100', container, props: { tab: 'orders' } });

    // Queue pause -> pause (idempotent) -> resume -> resume (idempotent) while mount is still pending.
    const p1 = app.pause();
    const p2 = app.pause();
    const r1 = app.resume();
    const r2 = app.resume();

    releaseMount();
    await Promise.all([app.mountPromise, p1, p2, r1, r2]);

    expect(events).toEqual(['bootstrap:ka-app', 'mount:ka-app', 'pause:ka-app', 'resume:ka-app']);
    expect(app.getStatus()).toBe(AppOrParcelStatus.MOUNTED);
    expect(receivedProps).toEqual([
      expect.objectContaining({ phase: 'pause', tab: 'orders' }),
      expect.objectContaining({ phase: 'resume', tab: 'orders' }),
    ]);

    // Pause then unmount directly cleans up container freeze state without resuming first.
    await app.pause();
    expect(container.inert).toBe(true);
    await app.unmount();
    expect(container.inert).toBe(false);
    expect(container.style.getPropertyValue('content-visibility')).toBe('');
    expect(events).toEqual([
      'bootstrap:ka-app',
      'mount:ka-app',
      'pause:ka-app',
      'resume:ka-app',
      'pause:ka-app',
      'unmount:ka-app',
    ]);
  });

  it('never steals a paused generation when another container loads the same app', async () => {
    const eventsA: string[] = [];
    const eventsB: string[] = [];

    loadAppMock
      .mockResolvedValueOnce(createMockGetter({ name: 'ka-iso', events: eventsA }))
      .mockResolvedValueOnce(createMockGetter({ name: 'ka-iso', events: eventsB }));

    const containerA = document.createElement('div');
    const containerB = document.createElement('div');
    document.body.append(containerA, containerB);

    const appA = loadMicroApp({ name: 'ka-iso', entry: '//localhost:7101', container: containerA });
    await appA.mountPromise;
    await appA.pause();

    // Another container loading the same name+entry must get a fresh generation, not steal A's paused one.
    const appB = loadMicroApp({ name: 'ka-iso', entry: '//localhost:7101', container: containerB });
    await appB.mountPromise;

    expect(loadAppMock).toHaveBeenCalledTimes(2);
    expect(eventsA).toEqual(['bootstrap:ka-iso', 'mount:ka-iso', 'pause:ka-iso']);
    expect(eventsB).toEqual(['bootstrap:ka-iso', 'mount:ka-iso']);

    await appA.resume();
    expect(eventsA).toEqual(['bootstrap:ka-iso', 'mount:ka-iso', 'pause:ka-iso', 'resume:ka-iso']);

    await appA.unload();
    await appB.unload();
  });

  it('freezes container without display:none or 0x0 collapse, restores scroll, focus/selection, and body portals', () => {
    const container = document.createElement('div');
    container.style.position = 'relative';
    container.style.width = '640px';
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      width: 640,
      height: 480,
      top: 0,
      right: 640,
      bottom: 480,
      left: 0,
      toJSON: () => ({}),
    });

    const scroller = document.createElement('div');
    const input = document.createElement('input');
    input.value = 'hello keep-alive';
    container.append(scroller, input);
    document.body.appendChild(container);

    const portal = document.createElement('div');
    portal.setAttribute('data-qk-portal', 'portal-app');
    const alreadyHiddenPortal = document.createElement('div');
    alreadyHiddenPortal.setAttribute('data-qk-portal', 'portal-app');
    alreadyHiddenPortal.hidden = true;
    document.body.append(portal, alreadyHiddenPortal);

    scroller.scrollTop = 320;
    scroller.scrollLeft = 40;
    input.focus();
    input.setSelectionRange(2, 7);
    const blurSpy = vi.spyOn(input, 'blur');
    const focusSpy = vi.spyOn(input, 'focus');

    pauseKeepAliveContainer(container, 'portal-app');

    // Strictly forbidden styles must NEVER be applied.
    expect(container.style.display).not.toBe('none');
    expect(container.style.width).toBe('640px');
    expect(container.style.height).toBe('480px');
    expect(container.style.getPropertyValue('content-visibility')).toBe('hidden');
    expect(container.style.getPropertyValue('contain')).toBe('layout style paint');
    expect(container.style.position).toBe('fixed');
    expect(container.style.left).toBe('-99999px');
    expect(container.style.visibility).toBe('hidden');
    expect(container.style.pointerEvents).toBe('none');
    expect(container.inert).toBe(true);
    expect(blurSpy).toHaveBeenCalledTimes(1);

    // Body portals hidden & inert.
    expect(portal.hidden).toBe(true);
    expect(portal.inert).toBe(true);
    expect(alreadyHiddenPortal.hidden).toBe(true);
    expect(alreadyHiddenPortal.inert).toBe(true);

    // Simulate engine scroll reset while hidden.
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;

    resumeKeepAliveContainer(container);

    // Original inline styles & inert restored.
    expect(container.style.position).toBe('relative');
    expect(container.style.width).toBe('640px');
    expect(container.style.height).toBe('');
    expect(container.style.getPropertyValue('content-visibility')).toBe('');
    expect(container.style.getPropertyValue('contain')).toBe('');
    expect(container.style.left).toBe('');
    expect(container.style.visibility).toBe('');
    expect(container.style.pointerEvents).toBe('');
    expect(container.inert).toBe(false);

    // Scroll, focus, selection, and portals restored faithfully.
    expect(scroller.scrollTop).toBe(320);
    expect(scroller.scrollLeft).toBe(40);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(input.selectionStart).toBe(2);
    expect(input.selectionEnd).toBe(7);
    expect(portal.hidden).toBe(false);
    expect(portal.inert).toBe(false);
    expect(alreadyHiddenPortal.hidden).toBe(true);
    expect(alreadyHiddenPortal.inert).toBe(false);
  });

  it('waits for concurrent in-flight updates before pausing and avoids unhandled rejections on failed updates', async () => {
    const events: string[] = [];
    let releaseSlowUpdate!: () => void;
    const slowUpdate = new Promise<void>((resolve) => {
      releaseSlowUpdate = resolve;
    });
    let updateCall = 0;

    loadAppMock.mockResolvedValueOnce(
      createMockGetter({
        name: 'ka-app',
        events,
        onUpdate: async (props) => {
          const idx = ++updateCall;
          events.push(`update-start:${idx}:${String(props.seq)}`);
          if (idx === 1) await slowUpdate;
          events.push(`update-end:${idx}:${String(props.seq)}`);
        },
      }),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const app = loadMicroApp({ name: 'ka-app', entry: '//localhost:7102', container });
    await app.mountPromise;

    const u1 = app.update!({ seq: 1 });
    const u2 = app.update!({ seq: 2 });
    const pausePromise = app.pause();

    // Pause must not execute while the slower first update is still pending.
    await Promise.resolve();
    expect(events).not.toContain('pause:ka-app');

    releaseSlowUpdate();
    await Promise.all([u1, u2, pausePromise]);
    expect(events.indexOf('update-end:1:1')).toBeLessThan(events.indexOf('pause:ka-app'));
    expect(events.indexOf('update-end:2:2')).toBeLessThan(events.indexOf('pause:ka-app'));

    await app.unload();

    // A rejecting update must not emit an unhandledRejection from internal update tracking.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      loadAppMock.mockResolvedValueOnce(
        createMockGetter({
          name: 'ka-app',
          events: [],
          onUpdate: () => Promise.reject(new Error('update boom')),
        }),
      );
      const app2 = loadMicroApp({ name: 'ka-app', entry: '//localhost:7103', container });
      await app2.mountPromise;
      await expect(app2.update!({ seq: 1 })).rejects.toThrow('update boom');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
