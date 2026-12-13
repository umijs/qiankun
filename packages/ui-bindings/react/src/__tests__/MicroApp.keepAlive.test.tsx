/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('qiankun', () => ({ loadMicroApp: vi.fn() }));

import React, { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { loadMicroApp } from 'qiankun';
import { createKeepAlivePool, MicroApp } from '../index';

const loadMicroAppMock = loadMicroApp as ReturnType<typeof vi.fn>;

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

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
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function render(root: Root, element: React.ReactNode) {
  await act(async () => {
    root.render(element);
  });
}

describe('React <MicroApp keepAlive />', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    events = [];
    parcels = [];
    loadMicroAppMock.mockImplementation((app: { name: string }) => {
      events.push(`mount:${app.name}`);
      const parcel = createParcel(app.name);
      parcels.push(parcel);
      return parcel;
    });

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('pauses on active=false, defers prop updates while paused, and resumes on active=true', async () => {
    const pool = createKeepAlivePool(4);
    await render(
      root,
      <MicroApp name="app-a" entry="//localhost:7100" keepAlive active keepAlivePool={pool} label="v1" />,
    );
    await settle();
    expect(events).toEqual(['mount:app-a']);

    await render(
      root,
      <MicroApp name="app-a" entry="//localhost:7100" keepAlive active={false} keepAlivePool={pool} label="v1" />,
    );
    await settle();
    expect(events).toEqual(['mount:app-a', 'pause:app-a']);

    // Prop update while paused must be deferred until resume.
    await render(
      root,
      <MicroApp name="app-a" entry="//localhost:7100" keepAlive active={false} keepAlivePool={pool} label="v2" />,
    );
    await settle();
    expect(events).toEqual(['mount:app-a', 'pause:app-a']);

    await render(
      root,
      <MicroApp name="app-a" entry="//localhost:7100" keepAlive active keepAlivePool={pool} label="v2" />,
    );
    await settle();
    expect(events).toEqual(['mount:app-a', 'pause:app-a', 'resume:app-a', 'update:app-a:v2']);
    expect(parcels).toHaveLength(1);
  });

  it('lazy-mounts when keepAlive starts inactive and leaves zero orphans under StrictMode', async () => {
    const pool = createKeepAlivePool(4);
    await render(
      root,
      <StrictMode>
        <MicroApp name="lazy" entry="//localhost:7100" keepAlive active={false} keepAlivePool={pool} />
      </StrictMode>,
    );
    await settle();
    expect(parcels).toHaveLength(0);

    await render(
      root,
      <StrictMode>
        <MicroApp name="lazy" entry="//localhost:7100" keepAlive active keepAlivePool={pool} />
      </StrictMode>,
    );
    await settle();

    const alive = parcels.filter((p) => p.unmount.mock.calls.length === 0);
    expect(alive).toHaveLength(1);
    expect(pool.size).toBe(1);
  });

  it('evicts the least-recently-used paused app via unmount+unload when keepAliveMax is exceeded and remounts it on revisit', async () => {
    const pool = createKeepAlivePool(2);
    const Tabs = ({ activeTab }: { activeTab: string }) => (
      <>
        <MicroApp
          name="a"
          entry="//localhost:7100"
          keepAlive
          active={activeTab === 'a'}
          keepAliveMax={2}
          keepAlivePool={pool}
        />
        <MicroApp
          name="b"
          entry="//localhost:7101"
          keepAlive
          active={activeTab === 'b'}
          keepAliveMax={2}
          keepAlivePool={pool}
        />
        <MicroApp
          name="c"
          entry="//localhost:7102"
          keepAlive
          active={activeTab === 'c'}
          keepAliveMax={2}
          keepAlivePool={pool}
        />
      </>
    );

    await render(root, <Tabs activeTab="a" />);
    await settle();
    expect(events).toEqual(['mount:a']);

    await render(root, <Tabs activeTab="b" />);
    await settle();
    expect(events).toEqual(['mount:a', 'pause:a', 'mount:b']);

    // Opening 'c' exceeds max=2 -> 'a' is evicted with unmount + unload!
    await render(root, <Tabs activeTab="c" />);
    await settle();
    expect(events).toContain('pause:b');
    expect(events).toContain('mount:c');
    expect(events).toContain('unmount:a');
    expect(events).toContain('unload:a');
    expect(pool.size).toBe(2);

    // Revisiting evicted 'a' cold-mounts a fresh instance and evicts 'b'.
    events = [];
    await render(root, <Tabs activeTab="a" />);
    await settle();
    expect(events).toContain('pause:c');
    expect(events).toContain('mount:a');
    expect(events).toContain('unmount:b');
    expect(events).toContain('unload:b');
    expect(pool.size).toBe(2);
  });

  it('retains the live instance in lifecycleRef when pause() rejects instead of double-mounting on next activation', async () => {
    const pool = createKeepAlivePool(4);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await render(
        root,
        <MicroApp name="flaky-pause" entry="//localhost:7100" keepAlive active keepAlivePool={pool} autoCaptureError />,
      );
      await settle();
      expect(parcels).toHaveLength(1);

      parcels[0].pause.mockRejectedValueOnce(new Error('pause failed'));

      await render(
        root,
        <MicroApp
          name="flaky-pause"
          entry="//localhost:7100"
          keepAlive
          active={false}
          keepAlivePool={pool}
          autoCaptureError
        />,
      );
      await settle();

      // Re-activating after a failed pause must NOT mount a duplicate instance!
      await render(
        root,
        <MicroApp name="flaky-pause" entry="//localhost:7100" keepAlive active keepAlivePool={pool} autoCaptureError />,
      );
      await settle();
      expect(parcels).toHaveLength(1);

      // A subsequent pause still targets the surviving mounted instance.
      await render(
        root,
        <MicroApp
          name="flaky-pause"
          entry="//localhost:7100"
          keepAlive
          active={false}
          keepAlivePool={pool}
          autoCaptureError
        />,
      );
      await settle();
      expect(parcels[0].pause).toHaveBeenCalledTimes(2);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
