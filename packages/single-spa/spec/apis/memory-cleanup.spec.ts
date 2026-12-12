import * as singleSpa from 'single-spa';

describe('single-spa memory and cleanup invariants', () => {
  it('unloads a NOT_BOOTSTRAPPED application cleanly without stalling', async () => {
    let active = true;
    let unloadCalls = 0;

    singleSpa.registerApplication({
      name: 'not-bootstrapped-unload',
      app: async () => ({
        bootstrap: async () => {},
        mount: async () => {},
        unmount: async () => {},
        unload: async () => {
          unloadCalls += 1;
        },
      }),
      activeWhen: () => active,
    });

    // Before start(), app loads into NOT_BOOTSTRAPPED without bootstrapping.
    await singleSpa.triggerAppChange();
    expect(singleSpa.getAppStatus('not-bootstrapped-unload')).toBe(singleSpa.AppOrParcelStatus.NOT_BOOTSTRAPPED);

    active = false;
    singleSpa.start();
    await singleSpa.unloadApplication('not-bootstrapped-unload');

    expect(unloadCalls).toBe(1);
    expect(singleSpa.getAppStatus('not-bootstrapped-unload')).toBe(singleSpa.AppOrParcelStatus.NOT_LOADED);
    await singleSpa.unregisterApplication('not-bootstrapped-unload');
  });

  it('handles concurrent unregisterApplication calls without removing an unrelated app', async () => {
    const noopApp = {
      bootstrap: async () => {},
      mount: async () => {},
      unmount: async () => {},
    };

    singleSpa.registerApplication('concurrent-target', noopApp, () => false);
    singleSpa.registerApplication('unrelated-survivor', noopApp, () => false);

    await Promise.all([
      singleSpa.unregisterApplication('concurrent-target'),
      singleSpa.unregisterApplication('concurrent-target'),
    ]);

    expect(singleSpa.getAppNames()).not.toContain('concurrent-target');
    expect(singleSpa.getAppNames()).toContain('unrelated-survivor');

    await singleSpa.unregisterApplication('unrelated-survivor');
  });

  it('honors once and AbortSignal on captured hashchange/popstate listeners', async () => {
    let onceCalls = 0;
    let signalCalls = 0;
    const ac = new AbortController();

    window.addEventListener(
      'hashchange',
      () => {
        onceCalls += 1;
      },
      { once: true },
    );
    window.addEventListener(
      'hashchange',
      () => {
        signalCalls += 1;
      },
      { signal: ac.signal },
    );

    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await singleSpa.triggerAppChange();
    expect(onceCalls).toBe(1);
    expect(signalCalls).toBe(1);

    ac.abort();
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await singleSpa.triggerAppChange();
    expect(onceCalls).toBe(1);
    expect(signalCalls).toBe(1);
  });
});
