/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('qiankun', () => ({ loadMicroApp: vi.fn() }));

import { createApp, h, nextTick, ref, type App } from 'vue';
import { loadMicroApp } from 'qiankun';
import { createKeepAlivePool, MicroApp } from '../index';

const loadMicroAppMock = loadMicroApp as ReturnType<typeof vi.fn>;

let events: string[] = [];
let parcels: Array<ReturnType<typeof createParcel>> = [];

function createParcel(appName: string) {
  let resolveUnmount!: () => void;
  const unmountPromise = new Promise<void>((resolve) => {
    resolveUnmount = resolve;
  });

  return {
    appName,
    mountPromise: Promise.resolve(null),
    unmountPromise,
    loadPromise: Promise.resolve(null),
    bootstrapPromise: Promise.resolve(null),
    getStatus: vi.fn(() => 'MOUNTED'),
    pause: vi.fn(async () => {
      events.push(`pause:${appName}`);
    }),
    resume: vi.fn(async () => {
      events.push(`resume:${appName}`);
    }),
    unmount: vi.fn(() => {
      events.push(`unmount:${appName}`);
      resolveUnmount();
      return unmountPromise;
    }),
    unload: vi.fn(async () => {
      events.push(`unload:${appName}`);
    }),
    update: vi.fn(async (props: Record<string, unknown>) => {
      events.push(`update:${appName}:${String(props.label ?? '')}`);
    }),
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Vue <MicroApp keepAlive />', () => {
  let host: HTMLDivElement;
  let app: App | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    events = [];
    parcels = [];
    loadMicroAppMock.mockImplementation((loadable: { name: string }) => {
      events.push(`mount:${loadable.name}`);
      const parcel = createParcel(loadable.name);
      parcels.push(parcel);
      return parcel;
    });

    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    host.remove();
    vi.restoreAllMocks();
  });

  it('pauses on active=false, defers appProps updates while paused, and resumes on active=true', async () => {
    const pool = createKeepAlivePool(4);
    const active = ref(true);
    const label = ref('v1');

    app = createApp({
      render: () =>
        h(MicroApp, {
          name: 'vue-a',
          entry: '//localhost:7100',
          keepAlive: true,
          active: active.value,
          keepAlivePool: pool,
          appProps: { label: label.value },
        }),
    });
    app.mount(host);
    await settle();
    expect(events).toEqual(['mount:vue-a']);

    active.value = false;
    await settle();
    expect(events).toEqual(['mount:vue-a', 'pause:vue-a']);

    label.value = 'v2';
    await settle();
    expect(events).toEqual(['mount:vue-a', 'pause:vue-a']);

    active.value = true;
    await settle();
    expect(events).toEqual(['mount:vue-a', 'pause:vue-a', 'resume:vue-a', 'update:vue-a:v2']);
    expect(parcels).toHaveLength(1);

    // Unmounting while paused cleans up cleanly.
    active.value = false;
    await settle();
    app.unmount();
    app = undefined;
    await settle();
    expect(events).toEqual([
      'mount:vue-a',
      'pause:vue-a',
      'resume:vue-a',
      'update:vue-a:v2',
      'pause:vue-a',
      'unmount:vue-a',
    ]);
    expect(pool.size).toBe(0);
  });

  it('evicts the oldest paused app via unmount+unload when keepAliveMax is exceeded and remounts on revisit', async () => {
    const pool = createKeepAlivePool(2);
    const activeTab = ref('a');

    app = createApp({
      render: () =>
        h('div', [
          h(MicroApp, {
            name: 'a',
            entry: '//localhost:7100',
            keepAlive: true,
            active: activeTab.value === 'a',
            keepAliveMax: 2,
            keepAlivePool: pool,
          }),
          h(MicroApp, {
            name: 'b',
            entry: '//localhost:7101',
            keepAlive: true,
            active: activeTab.value === 'b',
            keepAliveMax: 2,
            keepAlivePool: pool,
          }),
          h(MicroApp, {
            name: 'c',
            entry: '//localhost:7102',
            keepAlive: true,
            active: activeTab.value === 'c',
            keepAliveMax: 2,
            keepAlivePool: pool,
          }),
        ]),
    });
    app.mount(host);
    await settle();
    expect(events).toEqual(['mount:a']);

    activeTab.value = 'b';
    await settle();
    expect(events).toEqual(['mount:a', 'pause:a', 'mount:b']);

    activeTab.value = 'c';
    await settle();
    expect(events).toContain('pause:b');
    expect(events).toContain('mount:c');
    expect(events).toContain('unmount:a');
    expect(events).toContain('unload:a');
    expect(pool.size).toBe(2);

    events = [];
    activeTab.value = 'a';
    await settle();
    expect(events).toContain('pause:c');
    expect(events).toContain('mount:a');
    expect(events).toContain('unmount:b');
    expect(events).toContain('unload:b');
    expect(pool.size).toBe(2);
  });

  it('retains the live instance in lifecycle chain when pause() rejects instead of double-mounting on next activation', async () => {
    const pool = createKeepAlivePool(4);
    const active = ref(true);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      app = createApp({
        render: () =>
          h(MicroApp, {
            name: 'vue-flaky',
            entry: '//localhost:7100',
            keepAlive: true,
            active: active.value,
            keepAlivePool: pool,
            autoCaptureError: true,
          }),
      });
      app.mount(host);
      await settle();
      expect(parcels).toHaveLength(1);

      parcels[0].pause.mockRejectedValueOnce(new Error('vue pause failed'));

      active.value = false;
      await settle();

      // Re-activating must NOT mount a second duplicate instance.
      active.value = true;
      await settle();
      expect(parcels).toHaveLength(1);

      // Subsequent pause still reaches the surviving instance.
      active.value = false;
      await settle();
      expect(parcels[0].pause).toHaveBeenCalledTimes(2);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
