/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSandbox: vi.fn(),
  loadEntry: vi.fn(),
}));

vi.mock('@qiankunjs/loader', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadEntry: mocks.loadEntry,
}));

vi.mock('@qiankunjs/sandbox', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSandbox: mocks.createSandbox,
}));

import { addErrorHandler, removeErrorHandler, triggerAppChange } from '@qiankunjs/single-spa';
import { microApps, registerMicroApps, start } from '../registerMicroApps';

describe('registerMicroApps', () => {
  it('applies the per-app loadTimeout of a registered application', async () => {
    const errors: Error[] = [];
    const handler = (error: Error) => void errors.push(error);
    addErrorHandler(handler);
    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      registerMicroApps([
        {
          name: 'invalid-load-timeout-app',
          entry: '/invalid-load-timeout.html',
          container,
          activeRule: () => true,
          configuration: { loadTimeout: -1 },
        },
      ]);
      start();
      await triggerAppChange();

      expect(mocks.loadEntry).not.toHaveBeenCalledWith(
        '/invalid-load-timeout.html',
        expect.anything(),
        expect.anything(),
      );
      expect(errors.map((error) => error.message)).toContainEqual(
        expect.stringContaining('loadTimeout must be a finite non-negative number'),
      );
    } finally {
      removeErrorHandler(handler);
    }
  });

  it('warns and skips apps whose names were already registered across or within calls', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const container = document.createElement('div');
      const countBefore = microApps.length;

      registerMicroApps([
        {
          name: 'duplicate-warn-app',
          entry: '/dup-1.html',
          container,
          activeRule: () => false,
        },
        {
          name: 'duplicate-warn-app',
          entry: '/dup-2.html',
          container,
          activeRule: () => false,
        },
      ]);

      registerMicroApps([
        {
          name: 'duplicate-warn-app',
          entry: '/dup-3.html',
          container,
          activeRule: () => false,
        },
      ]);

      expect(microApps.length).toBe(countBefore + 1);
      expect(microApps.filter((app) => app.name === 'duplicate-warn-app')).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(
        '[qiankun]: App "duplicate-warn-app" has already been registered; skipping duplicate registration.',
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});
