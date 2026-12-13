/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoaderOpts } from '@qiankunjs/loader';
import type { IsolationPlugin } from '@qiankunjs/sandbox';
import type { MicroAppLifeCycles } from '../../types';

const loadEntryMock = vi.hoisted(() =>
  vi.fn((_entry: string, container: HTMLElement, opts?: LoaderOpts): Promise<MicroAppLifeCycles> => {
    const head = document.createElement('qiankun-head');
    container.appendChild(head);
    opts?.onDOMStreamSettled?.();
    return Promise.resolve({
      bootstrap: async () => {},
      mount: async () => {},
      unmount: async () => {},
    });
  }),
);

vi.mock('@qiankunjs/loader', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadEntry: loadEntryMock,
}));

import loadApp from '../loadApp';

describe('loadApp keep-alive rollback on plugin pause failure', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it('rolls back container freeze and earlier paused plugins when a custom plugin throws in pause()', async () => {
    const events: string[] = [];
    const healthyPlugin: IsolationPlugin = {
      name: 'healthy',
      pause: () => events.push('pause:healthy'),
      resume: () => events.push('resume:healthy'),
    };
    const failingPlugin: IsolationPlugin = {
      name: 'failing',
      pause: () => {
        events.push('pause:failing');
        throw new Error('plugin pause boom');
      },
      resume: () => events.push('resume:failing'),
    };

    const container = document.createElement('div');
    document.body.appendChild(container);

    const getter = await loadApp(
      { name: 'rollback-app', entry: 'http://localhost:7199/', container },
      {
        fetch: async () => new Response('<html><head></head><body></body></html>', { status: 200 }),
        sandbox: {
          plugins: [healthyPlugin, failingPlugin],
        },
      },
    );

    const config = getter(container);
    const mountHooks = Array.isArray(config.mount) ? config.mount : [config.mount];
    for (const hook of mountHooks) {
      await hook({ name: 'rollback-app' } as never);
    }

    await expect(config.pause?.({})).rejects.toThrow('plugin pause boom');

    // Container must NOT remain frozen offscreen, and earlier paused plugins must have resumed.
    expect(container.inert).toBe(false);
    expect(container.style.getPropertyValue('content-visibility')).toBe('');
    expect(events).toEqual(['pause:failing', 'pause:healthy', 'resume:healthy', 'resume:failing']);

    await getter.dispose();
  });
});
