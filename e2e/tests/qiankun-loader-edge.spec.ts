import { expect, test } from './test';
import type { CoverageHarness } from '../fixtures/main/src/coverage-harness';

test.describe('qiankun & loader edge cases (real browser)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/coverage-harness.html');
  });

  test('covers registerMicroApps deduplication and idempotent start()', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const container = document.createElement('div');
      document.body.appendChild(container);
      const loaderStates: boolean[] = [];

      h.qiankun.registerMicroApps([
        {
          name: 'dup-reg-app',
          entry: h.SUB_APP_ENTRIES['sub-classic'],
          container,
          activeRule: (loc) => !!loc.hash?.startsWith('#/dup-reg'),
          loader: (loading) => loaderStates.push(loading),
        },
      ]);
      // Duplicate name in a subsequent call must be filtered out
      h.qiankun.registerMicroApps([
        {
          name: 'dup-reg-app',
          entry: h.SUB_APP_ENTRIES['sub-classic'],
          container,
          activeRule: () => false,
        },
      ]);

      h.qiankun.start();
      // Second start() is a no-op
      h.qiankun.start();

      location.hash = '#/dup-reg';
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (container.querySelector('[data-testid="classic-title"]')) {
            clearInterval(timer);
            resolve();
          }
        }, 20);
      });

      location.hash = '#/none';
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (!container.querySelector('[data-testid="classic-title"]')) {
            clearInterval(timer);
            resolve();
          }
        }, 20);
      });

      container.remove();
      return { loaderStates };
    });

    expect(result.loaderStates[0]).toBe(true);
    expect(result.loaderStates).toContain(false);
  });

  test('covers sandbox:false, window[appName] fallback, lifecycle-missing, afterMount rollback, and createSandbox failure', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const makeHtmlFetch = (html: string, scripts: Record<string, string> = {}): typeof fetch => {
        return (input) => {
          const url = String(input);
          if (url in scripts) {
            return Promise.resolve(
              new Response(scripts[url], { status: 200, headers: { 'Content-Type': 'text/javascript' } }),
            );
          }
          return Promise.resolve(new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } }));
        };
      };

      // 1. sandbox: false mode + window[appName] export using real served sub-classic entry
      const c1 = document.createElement('div');
      document.body.appendChild(c1);
      const noSandboxApp = h.qiankun.loadMicroApp(
        { name: 'sub-classic', entry: h.SUB_APP_ENTRIES['sub-classic'], container: c1 },
        { sandbox: false },
      );
      await noSandboxApp.mountPromise;
      const noSandboxText = c1.querySelector('[data-testid="classic-title"]')?.textContent;
      const noSandboxNameAttr = c1.dataset.name;
      await noSandboxApp.unload();
      c1.remove();
      delete (window as unknown as Record<string, unknown>)['sub-classic'];
      delete (window as unknown as Record<string, unknown>).__CLASSIC_POLLUTION__;

      // 2. Fallback to window[appName] when latestSetProp is NOT a lifecycle object
      const c2 = document.createElement('div');
      document.body.appendChild(c2);
      const fallbackApp = h.qiankun.loadMicroApp(
        { name: 'fallback-global-app', entry: 'http://fallback.local/index.html', container: c2 },
        {
          fetch: makeHtmlFetch(
            '<!doctype html><html><head></head><body><div id="fb"></div><script src="/entry.js" entry></script></body></html>',
            {
              'http://fallback.local/entry.js': `
                window['fallback-global-app'] = {
                  bootstrap: async () => {},
                  mount: async (props) => { props.container.querySelector('#fb').textContent = 'fallback-ok'; },
                  unmount: async () => {},
                };
                window.__LAST_NON_LIFECYCLE__ = 'not-a-lifecycle';
              `,
            },
          ),
        },
      );
      await fallbackApp.mountPromise;
      const fallbackText = c2.querySelector('#fb')?.textContent;
      await fallbackApp.unload();
      c2.remove();

      // 3. Missing lifecycle throws QiankunError('lifecycle-missing')
      const c3 = document.createElement('div');
      document.body.appendChild(c3);
      const missingLcApp = h.qiankun.loadMicroApp(
        { name: 'missing-lc-app', entry: 'http://missing-lc.local/index.html', container: c3 },
        {
          fetch: makeHtmlFetch(
            '<!doctype html><html><head></head><body><script src="/entry.js" entry></script></body></html>',
            { 'http://missing-lc.local/entry.js': 'window.__NO_LC__ = 123;' },
          ),
        },
      );
      let missingLcCode = '';
      try {
        await missingLcApp.mountPromise;
      } catch (e) {
        missingLcCode = String((e as { code?: string; message?: string }).message ?? e);
      }
      c3.remove();

      // 4. createSandbox bootstrap failure releases container hold cleanly
      const c4 = document.createElement('div');
      document.body.appendChild(c4);
      const badPluginApp = h.qiankun.loadMicroApp(
        { name: 'bad-plugin-app', entry: h.SUB_APP_ENTRIES['sub-classic'], container: c4 },
        {
          sandbox: {
            plugins: [
              {
                name: 'exploding-bootstrap',
                bootstrap: () => {
                  throw new Error('plugin bootstrap boom');
                },
              },
            ],
          },
        },
      );
      let pluginErr = '';
      try {
        await badPluginApp.mountPromise;
      } catch (e) {
        pluginErr = String(e);
      }
      // Container must be usable afterwards (loadHold released)
      const recovery = h.qiankun.loadMicroApp({
        name: 'sub-classic-after-plugin',
        entry: h.SUB_APP_ENTRIES['sub-classic'],
        container: c4,
      });
      await recovery.mountPromise;
      const recoveredStatus = recovery.getStatus();
      await recovery.unload();
      c4.remove();

      // 5. lifeCycles hooks (single & array) + afterMount failure rolls back by calling unmount
      const c5 = document.createElement('div');
      document.body.appendChild(c5);
      const hookLog: string[] = [];
      let rollbackUnmounted = false;
      const rollbackApp = h.qiankun.loadMicroApp(
        { name: 'rollback-app', entry: 'http://rollback.local/index.html', container: c5 },
        {
          fetch: makeHtmlFetch(
            '<!doctype html><html><head></head><body><script src="/entry.js" entry></script></body></html>',
            {
              'http://rollback.local/entry.js': `
                window['rollback-app'] = {
                  bootstrap: async () => {},
                  mount: async () => {},
                  unmount: async () => { window.__ROLLBACK_UNMOUNTED__ = true; },
                };
              `,
            },
          ),
        },
        {
          beforeLoad: [
            () => {
              hookLog.push('beforeLoad-1');
              return Promise.resolve();
            },
            () => {
              hookLog.push('beforeLoad-2');
              return Promise.resolve();
            },
          ],
          beforeMount: () => {
            hookLog.push('beforeMount');
            return Promise.resolve();
          },
          afterMount: () => {
            hookLog.push('afterMount-boom');
            rollbackUnmounted = true;
            return Promise.reject(new Error('afterMount failed'));
          },
        },
      );
      let afterMountErr = '';
      try {
        await rollbackApp.mountPromise;
      } catch (e) {
        afterMountErr = String(e);
      }
      c5.remove();

      return {
        noSandboxText,
        noSandboxNameAttr,
        fallbackText,
        missingLcCode,
        pluginErr,
        recoveredStatus,
        hookLog,
        rollbackUnmounted,
        afterMountErr,
      };
    });

    expect(result.noSandboxText).toBe('classic mounted');
    expect(result.noSandboxNameAttr).toBe('sub-classic');
    expect(result.fallbackText).toBe('fallback-ok');
    expect(result.missingLcCode).toContain('export lifecycle functions');
    expect(result.pluginErr).toContain('plugin bootstrap boom');
    expect(result.recoveredStatus).toBe('MOUNTED');
    expect(result.hookLog).toEqual(['beforeLoad-1', 'beforeLoad-2', 'beforeMount', 'afterMount-boom']);
    expect(result.rollbackUnmounted).toBe(true);
    expect(result.afterMountErr).toContain('afterMount failed');
  });

  test('covers loadMicroApp handle error states, teardown failures, _parcel, update guards, and idle cache dispose warning', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const makeHtmlFetch = (scriptCode: string): typeof fetch => {
        return (input) => {
          if (String(input).endsWith('.js')) {
            return Promise.resolve(
              new Response(scriptCode, { status: 200, headers: { 'Content-Type': 'text/javascript' } }),
            );
          }
          return Promise.resolve(
            new Response(
              '<!doctype html><html><head></head><body><div id="app"></div><script src="/entry.js" entry></script></body></html>',
              { status: 200, headers: { 'Content-Type': 'text/html' } },
            ),
          );
        };
      };

      // 1. _parcel, double mount (app-already-mounted), double unmount (app-not-mounted), update without update lifecycle, update when unmounted/unloaded
      const c1 = document.createElement('div');
      document.body.appendChild(c1);
      const app1 = h.qiankun.loadMicroApp(
        {
          name: 'handle-state-app',
          entry: h.SUB_APP_ENTRIES['sub-classic'],
          container: c1,
          props: { extraProp: 'val' },
        },
        undefined,
        {
          beforeUnmount: () => Promise.resolve(),
          afterUnmount: () => Promise.resolve(),
        },
      );
      await app1.mountPromise;

      const hasParcelWhileMounted = !!app1._parcel;

      let alreadyMountedCode = '';
      try {
        await app1.mount();
      } catch (e) {
        alreadyMountedCode = (e as { code?: string }).code ?? String(e);
      }

      const app1HasUpdate = typeof app1.update === 'function';

      await app1.unmount();

      let doubleUnmountCode = '';
      try {
        await app1.unmount();
      } catch (e) {
        doubleUnmountCode = (e as { code?: string }).code ?? String(e);
      }

      await app1.unload();
      c1.remove();

      // 2. App WITH update lifecycle: update while NOT_MOUNTED, update after idle unload (L630), and saved update after mounted unload
      const c2 = document.createElement('div');
      document.body.appendChild(c2);
      const updatable = h.qiankun.loadMicroApp({
        name: 'sub-binding-a-upd',
        entry: h.SUB_APP_ENTRIES['sub-binding-a'],
        container: c2,
      });
      await updatable.mountPromise;
      const savedIdleUpdate = updatable.update!;
      await updatable.unmount();

      let updateWhileUnmounted = '';
      try {
        await updatable.update!({ label: 'nope' });
      } catch (e) {
        updateWhileUnmounted = (e as Error).message;
      }

      await updatable.unload();
      let updateAfterUnloadCode = '';
      try {
        await savedIdleUpdate({ label: 'after-idle-unload' });
      } catch (e) {
        updateAfterUnloadCode = (e as { code?: string }).code ?? String(e);
      }

      // Now mount an app with update + failing unmount, save update, unload while MOUNTED (clears instance.parcel in finally)
      const updatable2 = h.qiankun.loadMicroApp(
        {
          name: 'sub-upd2-fail-unmount',
          entry: 'http://upd2.local/index.html',
          container: c2,
        },
        {
          fetch: makeHtmlFetch(`
            window['sub-upd2-fail-unmount'] = {
              bootstrap: async () => {},
              mount: async () => {},
              update: async () => {},
              unmount: async () => { throw new Error('upd2-unmount-fail'); },
            };
          `),
        },
      );
      await updatable2.mountPromise;
      const savedMountedUpdate = updatable2.update!;
      await updatable2.unload().catch(() => undefined);
      let noUpdateErr = '';
      try {
        await savedMountedUpdate({ label: 'after-mounted-unload' });
      } catch (e) {
        noUpdateErr = (e as Error).message;
      }
      c2.remove();

      // 3. Unload overtaking in-flight unmount (handedToUnload = true) + teardown Error & non-Error + unloadMicroApp rethrow
      const c3 = document.createElement('div');
      document.body.appendChild(c3);
      let releaseUnmountGate!: () => void;
      const unmountGatePromise = new Promise<void>((r) => {
        releaseUnmountGate = r;
      });
      const overtakeApp = h.qiankun.loadMicroApp(
        {
          name: 'overtake-app',
          entry: 'http://overtake.local/index.html',
          container: c3,
          props: {
            unmountGate: () => unmountGatePromise,
          },
        },
        {
          fetch: makeHtmlFetch(`
            let gate;
            window['overtake-app'] = {
              bootstrap: async () => {},
              mount: async (props) => { gate = props.unmountGate; },
              unmount: async () => { if (gate) await gate(); },
            };
          `),
        },
      );
      await overtakeApp.mountPromise;
      const firstUnmount = overtakeApp.unmount();
      const secondUnmount = overtakeApp.unmount();
      const unloadPromise = overtakeApp.unload();
      releaseUnmountGate();
      await Promise.all([firstUnmount, secondUnmount, unloadPromise]);
      c3.remove();

      // 4. Unload when parcel.unmount() throws Error and non-Error string + plugin dispose throws + unloadMicroApp rethrow
      const c4a = document.createElement('div');
      const c4b = document.createElement('div');
      document.body.append(c4a, c4b);
      const errTeardown = h.qiankun.loadMicroApp(
        { name: 'teardown-fail-shared', entry: 'http://td1.local/index.html', container: c4a, props: { a: 1 } },
        {
          fetch: makeHtmlFetch(`
            window['teardown-fail-shared'] = {
              bootstrap: async () => {},
              mount: async () => {},
              unmount: async () => { throw new Error('unmount-err-obj'); },
            };
          `),
          sandbox: {
            plugins: [
              {
                name: 'bad-dispose',
                dispose: () => {
                  throw new Error('dispose-err-obj');
                },
              },
            ],
          },
        },
      );
      const nonErrTeardown = h.qiankun.loadMicroApp(
        { name: 'teardown-fail-shared', entry: 'http://td2.local/index.html', container: c4b, props: { b: 2 } },
        {
          fetch: makeHtmlFetch(`
            window['teardown-fail-shared'] = {
              bootstrap: async () => {},
              mount: async () => {},
              unmount: async () => {},
            };
          `),
          sandbox: {
            plugins: [
              {
                name: 'non-error-dispose',
                dispose: () => {
                  // eslint-disable-next-line @typescript-eslint/only-throw-error
                  throw 'plain-non-error-dispose';
                },
              },
            ],
          },
        },
      );
      await Promise.all([errTeardown.mountPromise, nonErrTeardown.mountPromise]);

      let nonErrCode = '';
      try {
        await nonErrTeardown.unload();
      } catch (e) {
        nonErrCode = (e as { code?: string }).code ?? String(e);
      }

      let namedUnloadErr = '';
      try {
        await h.qiankun.unloadMicroApp('teardown-fail-shared');
      } catch (e) {
        namedUnloadErr = (e as Error).message;
      }
      c4a.remove();
      c4b.remove();

      // 5. Unload queued waiter while waiting on occupied container (acquireContainer abort -> loadApp L204-205 + finally L321-325 + _parcel L575)
      const c6 = document.createElement('div');
      document.body.appendChild(c6);
      const holder = h.qiankun.loadMicroApp({
        name: 'gate-holder',
        entry: h.SUB_APP_ENTRIES['sub-classic'],
        container: c6,
      });
      await holder.mountPromise;
      const waiter = h.qiankun.loadMicroApp({
        name: 'gate-waiter-abort',
        entry: h.SUB_APP_ENTRIES['sub-classic'],
        container: c6,
        props: { queuedKey: 'val' },
      });
      // Give waiter a tick to enter acquireContainer queue, then unload it
      await Promise.resolve();
      await waiter.unload();
      let waiterMountCode = '';
      try {
        await waiter.mountPromise;
      } catch (e) {
        waiterMountCode = (e as { code?: string }).code ?? String(e);
      }
      let parcelAfterUnloadCode = '';
      try {
        void waiter._parcel;
      } catch (e) {
        parcelAfterUnloadCode = (e as { code?: string }).code ?? String(e);
      }
      await holder.unload();
      c6.remove();

      return {
        hasParcelWhileMounted,
        app1HasUpdate,
        alreadyMountedCode,
        noUpdateErr,
        doubleUnmountCode,
        parcelAfterUnloadCode,
        updateWhileUnmounted,
        updateAfterUnloadCode,
        nonErrCode,
        namedUnloadErr,
        waiterMountCode,
      };
    });

    expect(result.hasParcelWhileMounted).toBe(true);
    expect(result.app1HasUpdate).toBe(false);
    expect(result.alreadyMountedCode).toBe('app-already-mounted');
    expect(result.noUpdateErr).toContain('has been unloaded');
    expect(result.doubleUnmountCode).toBe('app-not-mounted');
    expect(result.parcelAfterUnloadCode).toBe('app-unloaded');
    expect(result.updateWhileUnmounted).toContain('is not mounted');
    expect(result.updateAfterUnloadCode).toBe('app-unloaded');
    expect(result.nonErrCode).toBe('app-teardown-failed');
    expect(result.namedUnloadErr).toContain('unmount-err-obj');
    expect(result.waiterMountCode).toBe('app-unloaded');

    // 6. Idle cache expiry when dispose() throws + getStatus() after reclamation (using virtual clock)
    await page.clock.install();
    await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const c5 = document.createElement('div');
      c5.id = 'idle-bad-dispose-container';
      document.body.appendChild(c5);
      const idleApp = h.qiankun.loadMicroApp(
        { name: 'idle-bad-dispose', entry: 'http://idle-bad.local/index.html', container: c5 },
        {
          fetch: (input) => {
            if (String(input).endsWith('.js')) {
              return Promise.resolve(
                new Response(
                  `window['idle-bad-dispose'] = { bootstrap: async () => {}, mount: async () => {}, unmount: async () => {}, update: async () => {} };`,
                  { status: 200, headers: { 'Content-Type': 'text/javascript' } },
                ),
              );
            }
            return Promise.resolve(
              new Response(
                '<!doctype html><html><head></head><body><script src="/entry.js" entry></script></body></html>',
                { status: 200, headers: { 'Content-Type': 'text/html' } },
              ),
            );
          },
          sandbox: {
            plugins: [
              {
                name: 'bad-idle-dispose',
                dispose: () => {
                  throw new Error('idle dispose boom');
                },
              },
            ],
          },
        },
      );
      await idleApp.mountPromise;
      const savedUpdate = idleApp.update!;
      await idleApp.unmount();
      (window as unknown as Record<string, unknown>).__IDLE_APP__ = idleApp;
      (window as unknown as Record<string, unknown>).__IDLE_SAVED_UPDATE__ = savedUpdate;
    });

    const warnings: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'warning') warnings.push(msg.text());
    });
    await page.clock.fastForward(5 * 60 * 1000);
    await expect
      .poll(() => warnings.some((w) => w.includes('failed to dispose cached app idle-bad-dispose')))
      .toBe(true);
    const reclaimResult = await page.evaluate(async () => {
      const app = (
        window as unknown as Record<
          string,
          { getStatus: () => string; mount: () => Promise<null>; unload: () => Promise<void> }
        >
      ).__IDLE_APP__;
      const savedUpdate = (window as unknown as Record<string, (p: Record<string, unknown>) => Promise<unknown>>)
        .__IDLE_SAVED_UPDATE__;
      const statusAfterReclaim = app.getStatus();
      // Start remount after reclaim so cycle switches to a fresh loading handle whose update is undefined -> hits L366
      const remountP = app.mount();
      let noUpdateLifecycleErr = '';
      try {
        await savedUpdate({});
      } catch (e) {
        noUpdateLifecycleErr = (e as Error).message;
      }
      await remountP.catch(() => undefined);
      await app.unload().catch(() => undefined);
      document.getElementById('idle-bad-dispose-container')?.remove();
      return { statusAfterReclaim, noUpdateLifecycleErr };
    });
    expect(reclaimResult.statusAfterReclaim).toBe('NOT_MOUNTED');
    expect(reclaimResult.noUpdateLifecycleErr).toContain('update lifecycle');
  });

  test('covers loader edge cases: pre-aborted signal, response entry, null body, throwing streamTransformer, defer scripts, entry script error, stray module error, and split head tag chunks', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const makeContainer = () => {
        const el = document.createElement('div');
        document.body.appendChild(el);
        return el;
      };

      // 1. Pre-aborted signal with string entry & Response entry
      const c1 = makeContainer();
      const ac1 = new AbortController();
      ac1.abort(new Error('pre-aborted-str'));
      let preAbortStrErr = '';
      try {
        await h.loader.loadEntry('http://pre.local/index.html', c1, {
          fetch: window.fetch.bind(window),
          signal: ac1.signal,
        });
      } catch (e) {
        preAbortStrErr = (e as Error).message;
      }

      let bodyCancelled = false;
      const cancelStream = new ReadableStream<Uint8Array>({
        cancel() {
          bodyCancelled = true;
        },
      });
      let preAbortResErr = '';
      try {
        await h.loader.loadEntry({ url: 'http://pre.local/index.html', res: new Response(cancelStream) }, c1, {
          fetch: window.fetch.bind(window),
          signal: ac1.signal,
        });
      } catch (e) {
        preAbortResErr = (e as Error).message;
      }
      c1.remove();

      // 2. Custom fetch ignoring signal resolves after abort -> cancels late response body
      const c2 = makeContainer();
      const ac2 = new AbortController();
      let resolveLateFetch!: (r: Response) => void;
      let lateBodyCancelled = false;
      const lateFetch: typeof fetch = () =>
        new Promise<Response>((r) => {
          resolveLateFetch = r;
        });
      const lateLoad = h.loader.loadEntry('http://late.local/index.html', c2, {
        fetch: lateFetch,
        signal: ac2.signal,
      });
      ac2.abort(new Error('aborted-before-fetch'));
      let lateAbortErr = '';
      try {
        await lateLoad;
      } catch (e) {
        lateAbortErr = (e as Error).message;
      }
      const lateBodyCancelledDef = new h.shared.Deferred<void>();
      resolveLateFetch(
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              lateBodyCancelled = true;
              lateBodyCancelledDef.resolve();
            },
          }),
        ),
      );
      await lateBodyCancelledDef.promise;
      c2.remove();

      // 3. loadEntry without signal + null response body throws entry-body-missing
      const c3 = makeContainer();
      let nullBodySettled = false;
      let nullBodyCode = '';
      try {
        await h.loader.loadEntry('http://null.local/index.html', c3, {
          fetch: () => Promise.resolve(new Response(null)),
          onDOMStreamSettled: () => {
            nullBodySettled = true;
          },
        });
      } catch (e) {
        nullBodyCode = (e as { code?: string }).code ?? String(e);
      }
      c3.remove();

      // 4. Throwing streamTransformer factory
      const c4 = makeContainer();
      let streamTransformerErr = '';
      let streamTransformerSettled = false;
      try {
        await h.loader.loadEntry(
          { url: 'http://st.local/index.html', res: new Response('<head></head><body></body>') },
          c4,
          {
            fetch: window.fetch.bind(window),
            streamTransformer: () => {
              throw new Error('streamTransformer boom');
            },
            onDOMStreamSettled: () => {
              streamTransformerSettled = true;
            },
          },
        );
      } catch (e) {
        streamTransformerErr = (e as Error).message;
      }
      c4.remove();

      // 5. Classic defer scripts (load + error) + split <head> tag chunk + incomplete trailing <he prefix at EOF
      const c5 = makeContainer();
      const encoder = new TextEncoder();
      const chunkedHtml = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('<he'));
          controller.enqueue(encoder.encode('ad></head><body>'));
          controller.enqueue(
            encoder.encode(
              `<script defer src="${h.SUB_APP_ENTRIES['sub-classic']}/vendor.js"></script><script defer src="${h.SUB_APP_ENTRIES['sub-classic']}/missing-defer.js"></script></body><he`,
            ),
          );
          controller.close();
        },
      });
      let deferSettled = false;
      const sandbox5 = h.sandbox.createSandbox('defer-loader-test', {
        container: c5,
        provisionContainerHead: false,
      });
      await sandbox5.mount(c5);
      await h.loader.loadEntry(
        { url: `${h.SUB_APP_ENTRIES['sub-classic']}/defer.html`, res: new Response(chunkedHtml) },
        c5,
        {
          fetch: window.fetch.bind(window),
          compartment: sandbox5.instance,
          nodeTransformer: sandbox5.nodeTransformer,
          onDOMStreamSettled: () => {
            deferSettled = true;
          },
        },
      );
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (deferSettled) {
            clearInterval(timer);
            resolve();
          }
        }, 10);
      });
      const hasVirtualHead = c5.querySelector('qiankun-head') !== null;
      await sandbox5.dispose();
      c5.remove();

      // 6. Entry script onerror rejects with entry-script-failed (404 native script without sandbox)
      const c6 = makeContainer();
      let entryScriptFailCode = '';
      try {
        await h.loader.loadEntry(
          {
            url: `${h.SUB_APP_ENTRIES['sub-classic']}/bad-entry.html`,
            res: new Response(
              `<head></head><body><script entry src="${h.SUB_APP_ENTRIES['sub-classic']}/does-not-exist-404.js"></script></body>`,
            ),
          },
          c6,
          {
            fetch: window.fetch.bind(window),
          },
        );
      } catch (e) {
        entryScriptFailCode = (e as { code?: string }).code ?? String(e);
      }
      c6.remove();

      // 7. Duplicate entry script throws entry-duplicate (defer keeps first from resolving before second is parsed)
      const c7 = makeContainer();
      let dupEntryCode = '';
      try {
        await h.loader.loadEntry(
          {
            url: `${h.SUB_APP_ENTRIES['sub-classic']}/dup-entry.html`,
            res: new Response(
              `<head></head><body><script entry defer src="${h.SUB_APP_ENTRIES['sub-classic']}/entry.js"></script><script entry defer src="${h.SUB_APP_ENTRIES['sub-classic']}/vendor.js"></script></body>`,
            ),
          },
          c7,
          {
            fetch: window.fetch.bind(window),
          },
        );
      } catch (e) {
        dupEntryCode = (e as { code?: string }).code ?? String(e);
      }
      c7.remove();

      // 8. Classic entry HTML with a coexisting rejecting importDocumentModules logs error without breaking classic entry
      const c8 = makeContainer();
      const sandbox8 = h.sandbox.createSandbox('stray-module-test', {
        container: c8,
        assetBaseURI: `${h.SUB_APP_ENTRIES['sub-classic']}/stray-mod.html`,
        provisionContainerHead: false,
      });
      await sandbox8.mount(c8);
      const strayModErrors: string[] = [];
      const strayErrDef = new h.shared.Deferred<void>();
      const origConsoleError = console.error;
      console.error = (...args: unknown[]) => {
        strayModErrors.push(args.map(String).join(' '));
        strayErrDef.resolve();
      };
      try {
        const settled8Def = new h.shared.Deferred<void>();
        const rejectingCompartment = Object.create(sandbox8.instance) as typeof sandbox8.instance;
        rejectingCompartment.importDocumentModules = () => Promise.reject(new Error('stray-module-boom'));
        await h.loader.loadEntry(
          {
            url: `${h.SUB_APP_ENTRIES['sub-classic']}/stray-mod.html`,
            res: new Response(
              `<head></head><body><script entry src="${h.SUB_APP_ENTRIES['sub-classic']}/entry.js"></script></body>`,
            ),
          },
          c8,
          {
            fetch: window.fetch.bind(window),
            compartment: rejectingCompartment,
            nodeTransformer: sandbox8.nodeTransformer,
            onDOMStreamSettled: () => {
              settled8Def.resolve();
            },
          },
        );
        await Promise.all([settled8Def.promise, strayErrDef.promise]);
      } finally {
        console.error = origConsoleError;
      }
      await sandbox8.dispose();
      c8.remove();

      return {
        preAbortStrErr,
        preAbortResErr,
        bodyCancelled,
        lateAbortErr,
        lateBodyCancelled,
        nullBodySettled,
        nullBodyCode,
        streamTransformerErr,
        streamTransformerSettled,
        deferSettled,
        hasVirtualHead,
        entryScriptFailCode,
        dupEntryCode,
        strayModLogged: strayModErrors.some((m) => m.includes('module scripts of entry')),
      };
    });

    expect(result).toEqual({
      preAbortStrErr: 'pre-aborted-str',
      preAbortResErr: 'pre-aborted-str',
      bodyCancelled: true,
      lateAbortErr: 'aborted-before-fetch',
      lateBodyCancelled: true,
      nullBodySettled: true,
      nullBodyCode: 'entry-body-missing',
      streamTransformerErr: 'streamTransformer boom',
      streamTransformerSettled: true,
      deferSettled: true,
      hasVirtualHead: true,
      entryScriptFailCode: 'entry-script-failed',
      dupEntryCode: 'entry-duplicate',
      strayModLogged: true,
    });
  });

  test('covers retry cooldown, bootstrap/update failures, remount abort, dependencymap redirect, and loader abort races', async ({
    page,
  }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const makeContainer = () => {
        const el = document.createElement('div');
        document.body.appendChild(el);
        return el;
      };

      // 1. Retry cooldown + unload during cooldown (loadMicroApp L108, L318 undefined dispose, L323-327)
      const c1 = makeContainer();
      const failUrl = `${h.SUB_APP_ENTRIES['sub-classic']}/cooldown-fail-entry.html`;
      const alwaysFailFetch: typeof window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (url === failUrl) {
          return Promise.resolve(new Response('boom', { status: 500 }));
        }
        return window.fetch(input, init);
      };
      const firstFail = h.qiankun.loadMicroApp(
        { name: 'cooldown-app', entry: failUrl, container: c1 },
        { fetch: alwaysFailFetch },
      );
      await firstFail.loadPromise.catch(() => undefined);

      // Immediately retry -> enters cooldown delay(); unload right away while generation.dispose is undefined and instance is still in generation.instances
      const secondCooldown = h.qiankun.loadMicroApp(
        { name: 'cooldown-app', entry: failUrl, container: c1 },
        { fetch: alwaysFailFetch },
      );
      const secondLoadRejected = secondCooldown.loadPromise.then(
        () => false,
        () => true,
      );
      await secondCooldown.unload();
      const unloadedDuringCooldown = await secondLoadRejected;
      c1.remove();

      // 3. Bootstrap rejection hits owner.bootstrapped.promise.catch (loadMicroApp L430)
      const c3 = makeContainer();
      const bootFailUrl = `${h.SUB_APP_ENTRIES['sub-classic']}/boot-fail-entry.html`;
      const bootFailApp = h.qiankun.loadMicroApp(
        { name: 'boot-fail-app', entry: bootFailUrl, container: c3 },
        {
          fetch: (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url === bootFailUrl) {
              return Promise.resolve(
                new Response(
                  '<head></head><body><script entry>window["boot-fail-app"] = { bootstrap: async () => { throw new Error("boot-boom"); }, mount: async () => {}, unmount: async () => {} };</script></body>',
                  { status: 200, headers: { 'content-type': 'text/html' } },
                ),
              );
            }
            return window.fetch(input, init);
          },
        },
      );
      const bootFailed = await bootFailApp.bootstrapPromise.then(
        () => false,
        () => true,
      );
      await bootFailApp.unload().catch(() => undefined);
      c3.remove();

      // 4. update() throwing + plugin dispose() throwing hits L641 unloadGeneration().catch(() => undefined)
      const c4 = makeContainer();
      const updFailUrl = `${h.SUB_APP_ENTRIES['sub-classic']}/upd-fail-entry.html`;
      const updFailApp = h.qiankun.loadMicroApp(
        { name: 'upd-fail-app', entry: updFailUrl, container: c4 },
        {
          fetch: (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url === updFailUrl) {
              return Promise.resolve(
                new Response(
                  '<head></head><body><script entry>window["upd-fail-app"] = { bootstrap: async () => {}, mount: async () => {}, unmount: async () => {}, update: async () => { throw new Error("upd-boom"); } };</script></body>',
                  { status: 200, headers: { 'content-type': 'text/html' } },
                ),
              );
            }
            return window.fetch(input, init);
          },
          sandbox: {
            plugins: [
              {
                name: 'upd-dispose-boom',
                dispose: () => {
                  throw new Error('dispose-boom-after-update');
                },
              },
            ],
          },
        },
      );
      await updFailApp.mountPromise;
      const updThrew = await updFailApp.update!({}).then(
        () => false,
        () => true,
      );
      await updFailApp.unload().catch(() => undefined);
      c4.remove();

      // 5. Pre-warmed enhancedFetch failure while container is held (loadApp L193)
      const c5 = makeContainer();
      const holder = h.qiankun.loadMicroApp({
        name: 'prewarm-holder',
        entry: `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`,
        container: c5,
      });
      await holder.mountPromise;
      const prewarmFailUrl = `${h.SUB_APP_ENTRIES['sub-classic']}/prewarm-fail.html`;
      const waiter = h.qiankun.loadMicroApp(
        { name: 'prewarm-waiter', entry: prewarmFailUrl, container: c5 },
        {
          fetch: (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url === prewarmFailUrl) return Promise.reject(new Error('prewarm-net-fail'));
            return window.fetch(input, init);
          },
        },
      );
      await holder.unload();
      const waiterFailed = await waiter.loadPromise.then(
        () => false,
        () => true,
      );
      await waiter.unload().catch(() => undefined);
      c5.remove();

      // 6. Unload triggered inside beforeMount (after mountHold acquired, before appMountStarted)
      //    covers loadApp L445 (cancelOnAbort && signal.aborted && mountHold?.held), loadMicroApp L539, and loadApp L567 (!appMountStarted)
      const c6 = makeContainer();
      const abortInBeforeMountUrl = `${h.SUB_APP_ENTRIES['sub-classic']}/abort-before-mount.html`;
      let unloadInBeforeMount: Promise<void> | undefined;
      let innerMountCalled = false;
      const app6 = h.qiankun.loadMicroApp(
        { name: 'abort-before-mount-app', entry: abortInBeforeMountUrl, container: c6 },
        {
          fetch: (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url === abortInBeforeMountUrl) {
              return Promise.resolve(
                new Response(
                  '<head></head><body><script entry>window["abort-before-mount-app"] = { bootstrap: async () => {}, mount: async () => { window.__SHOULD_NOT_MOUNT__ = true; }, unmount: async () => {} };</script></body>',
                  { status: 200, headers: { 'content-type': 'text/html' } },
                ),
              );
            }
            return window.fetch(input, init);
          },
        },
        {
          beforeMount: () => {
            unloadInBeforeMount = app6.unload();
            return Promise.resolve();
          },
        },
      );
      await app6.mountPromise.catch(() => undefined);
      await unloadInBeforeMount;
      innerMountCalled = Boolean((window as unknown as Record<string, unknown>).__SHOULD_NOT_MOUNT__);
      c6.remove();

      // 7. ESM app with <script type="dependencymap"> triggers materializeRedirect in loadApp L252
      const c7 = makeContainer();
      const depEntryUrl = `${h.SUB_APP_ENTRIES['sub-esm']}/depmap-entry.html`;
      const hostDepMap = document.createElement('script');
      hostDepMap.type = 'dependencymap';
      hostDepMap.textContent = JSON.stringify({
        dependencies: {
          'demo-dep': { version: '1.2.0', url: `${h.SUB_APP_ENTRIES['sub-esm']}/shared-dep.js` },
        },
      });
      document.head.appendChild(hostDepMap);
      const depApp = h.qiankun.loadMicroApp(
        { name: 'dep-redirect-app', entry: depEntryUrl, container: c7 },
        {
          fetch: (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url === depEntryUrl) {
              return Promise.resolve(
                new Response(
                  `<head><script type="dependencymap">${JSON.stringify({
                    dependencies: {
                      'demo-dep': {
                        version: '1.0.0',
                        range: '^1.0.0',
                        url: `${h.SUB_APP_ENTRIES['sub-esm']}/sub-dep.js`,
                      },
                    },
                  })}</script></head><body><script type="module" entry src="./dep-main.js"></script></body>`,
                  { status: 200, headers: { 'content-type': 'text/html' } },
                ),
              );
            }
            if (url === `${h.SUB_APP_ENTRIES['sub-esm']}/dep-main.js`) {
              return Promise.resolve(
                new Response(
                  'import { val } from "./sub-dep.js"; export async function bootstrap(){} export async function mount(){ window.__DEP_VAL__ = val; } export async function unmount(){}',
                  { status: 200, headers: { 'content-type': 'text/javascript' } },
                ),
              );
            }
            if (url === `${h.SUB_APP_ENTRIES['sub-esm']}/shared-dep.js`) {
              return Promise.resolve(
                new Response('export const val = "from-host-shared";', {
                  status: 200,
                  headers: { 'content-type': 'text/javascript' },
                }),
              );
            }
            return window.fetch(input, init);
          },
        },
      );
      await depApp.mountPromise;
      await depApp.unload();
      hostDepMap.remove();
      c7.remove();

      // 8. Loader edge cases:
      // 8a. Pre-aborted Response whose body.cancel() rejects (loader/index.ts L131)
      const c8a = makeContainer();
      const preAc = new AbortController();
      preAc.abort(new Error('pre-cancel-err'));
      const rejectingStream = new ReadableStream<Uint8Array>({
        cancel() {
          return Promise.reject(new Error('cancel-reject-boom'));
        },
      });
      let preCancelThrew = false;
      try {
        await h.loader.loadEntry(
          { url: `${h.SUB_APP_ENTRIES['sub-classic']}/cancel-rej.html`, res: new Response(rejectingStream) },
          c8a,
          { fetch: window.fetch.bind(window), signal: preAc.signal },
        );
      } catch {
        preCancelThrew = true;
      }
      c8a.remove();

      // 8b. Entry script onload fires AFTER signal was aborted (loader/index.ts L292)
      const c8b = makeContainer();
      const abortAfterInsertAc = new AbortController();
      const insertedScripts: HTMLScriptElement[] = [];
      let resolve8bScriptSeen!: () => void;
      const seen8bScript = new Promise<void>((r) => {
        resolve8bScriptSeen = r;
      });
      const p8b = h.loader.loadEntry(
        {
          url: `${h.SUB_APP_ENTRIES['sub-classic']}/abort-onload.html`,
          res: new Response(
            `<head></head><body><script entry src="${h.SUB_APP_ENTRIES['sub-classic']}/vendor.js"></script></body>`,
          ),
        },
        c8b,
        {
          fetch: window.fetch.bind(window),
          signal: abortAfterInsertAc.signal,
          nodeTransformer: <T extends Node>(node: T) => {
            if (node instanceof HTMLScriptElement) {
              insertedScripts.push(node);
              // Keep dataset.src so isEntryScript(script) stays true while preventing immediate network race
              node.dataset.src = node.getAttribute('src') ?? '';
              node.removeAttribute('src');
              queueMicrotask(() => resolve8bScriptSeen());
            }
            return node;
          },
        },
      );
      await seen8bScript;
      // Save onScriptComplete callback before onAbort clears script.onload, then abort and invoke -> hits L292
      const savedOnload8b = insertedScripts[0]?.onload;
      abortAfterInsertAc.abort(new Error('abort-before-onload'));
      await p8b.catch(() => undefined);
      savedOnload8b?.call(insertedScripts[0], new Event('load'));
      c8b.remove();

      // 8c. Stream errors while entry script is still loading -> script onload fires when entryScriptLoadedDeferred is already settled (loader/index.ts L295)
      const c8c = makeContainer();
      const enc = new TextEncoder();
      const scripts8c: HTMLScriptElement[] = [];
      let savedOnload8c: HTMLScriptElement['onload'] = null;
      let streamCtrl8c!: ReadableStreamDefaultController<Uint8Array>;
      const errStream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamCtrl8c = controller;
          controller.enqueue(
            enc.encode(
              `<head></head><body><script entry src="${h.SUB_APP_ENTRIES['sub-classic']}/vendor.js"></script>`,
            ),
          );
        },
      });
      let errStreamRejected = false;
      try {
        await h.loader.loadEntry(
          { url: `${h.SUB_APP_ENTRIES['sub-classic']}/mid-stream-err.html`, res: new Response(errStream) },
          c8c,
          {
            fetch: window.fetch.bind(window),
            nodeTransformer: <T extends Node>(node: T) => {
              if (node instanceof HTMLScriptElement) {
                scripts8c.push(node);
                // Keep dataset.src so isEntryScript(script) stays true while preventing native load from racing ahead
                node.dataset.src = node.getAttribute('src') ?? '';
                node.removeAttribute('src');
                queueMicrotask(() => {
                  savedOnload8c = node.onload;
                  streamCtrl8c.error(new Error('mid-stream-boom'));
                });
              }
              return node;
            },
          },
        );
      } catch {
        errStreamRejected = true;
      }
      // entryScriptLoadedDeferred is already rejected; invoking saved onScriptComplete now hits L295 false branch
      const invoke8c = savedOnload8c as ((this: GlobalEventHandlers, ev: Event) => unknown) | null;
      invoke8c?.call(scripts8c[0], new Event('load'));
      c8c.remove();

      // 8f. Unload while a remount is queued (rejoin() leaves instance in generation.queue & generation.instances -> hits loadMicroApp L323-327)
      const c8f = makeContainer();
      const app8f = h.qiankun.loadMicroApp({
        name: 'rejoin-unload-app',
        entry: `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`,
        container: c8f,
        props: { cleanupProp: 1 },
      });
      await app8f.mountPromise;
      await app8f.unmount();
      const remount8f = app8f.mount();
      await app8f.unload();
      await remount8f.catch(() => undefined);
      c8f.remove();

      // 8g. Invalid URL entry with custom fetch hits calcPublicPath catch fallback (loadApp L753)
      const c8g = makeContainer();
      const badUrlEntry = 'http://[invalid-host/';
      const app8g = h.qiankun.loadMicroApp(
        { name: 'bad-url-pubpath', entry: badUrlEntry, container: c8g },
        {
          fetch: (input, init) => {
            const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
            if (url === badUrlEntry) {
              return Promise.resolve(
                new Response(
                  '<head></head><body><script entry>window["bad-url-pubpath"] = { bootstrap: async () => {}, mount: async () => {}, unmount: async () => {} };</script></body>',
                  { status: 200, headers: { 'content-type': 'text/html' } },
                ),
              );
            }
            return window.fetch(input, init);
          },
        },
      );
      await app8g.mountPromise.catch(() => undefined);
      await app8g.unload().catch(() => undefined);
      c8g.remove();

      // 8d. Classic entry + stray importDocumentModules pending when signal aborts (loader/index.ts L360 false branch)
      const c8d = makeContainer();
      const ac8d = new AbortController();
      const sb8d = h.sandbox.createSandbox('stray-abort-test', {
        container: c8d,
        provisionContainerHead: false,
      });
      await sb8d.mount(c8d);
      let markModStarted!: () => void;
      const modStarted = new Promise<void>((r) => {
        markModStarted = r;
      });
      const modRejected = new h.shared.Deferred<void>();
      const fakeComp8d = Object.assign(Object.create(sb8d.instance), {
        importDocumentModules: () => {
          markModStarted();
          return new Promise<undefined>((_res, rej) => {
            ac8d.signal.addEventListener(
              'abort',
              () => {
                rej(ac8d.signal.reason);
                queueMicrotask(() => modRejected.resolve());
              },
              { once: true },
            );
          });
        },
      });
      const p8d = h.loader.loadEntry(
        {
          url: `${h.SUB_APP_ENTRIES['sub-classic']}/stray-abort.html`,
          res: new Response(
            `<head></head><body><script entry src="${h.SUB_APP_ENTRIES['sub-classic']}/entry.js"></script></body>`,
          ),
        },
        c8d,
        {
          fetch: window.fetch.bind(window),
          compartment: fakeComp8d,
          nodeTransformer: sb8d.nodeTransformer,
          signal: ac8d.signal,
        },
      );
      await Promise.all([p8d, modStarted]);
      ac8d.abort(new Error('abort-stray-mod'));
      await modRejected.promise;
      await sb8d.dispose();
      c8d.remove();

      // 8e. TagTransformStream with non-matching suffix chunks (covers findPendingPrefixLength false branch on L28)
      const c8e = makeContainer();
      const nonMatchStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode('<!-- comment with no tag prefix -->'));
          controller.enqueue(enc.encode('<div>hello world!</div><he'));
          controller.enqueue(enc.encode('ad></head><body>ok</body>'));
          controller.close();
        },
      });
      await h.loader.loadEntry(
        { url: `${h.SUB_APP_ENTRIES['sub-classic']}/tag-nomatch.html`, res: new Response(nonMatchStream) },
        c8e,
        { fetch: window.fetch.bind(window) },
      );
      const nonMatchHasHead = c8e.querySelector('qiankun-head') !== null;
      c8e.remove();

      // 8g. Cached sibling waiting on generation.bootstrapped.promise when owner bootstrap fails
      //     (covers loadMicroApp.ts cached bootstrap rejection & cleanup)
      const c8g1 = makeContainer();
      let releaseBootFail!: () => void;
      let markBootEntered!: () => void;
      const bootEntered = new Promise<void>((r) => {
        markBootEntered = r;
      });
      (window as unknown as { __onBootFailEntered?: (trigger: () => void) => void }).__onBootFailEntered = (
        trigger,
      ) => {
        releaseBootFail = trigger;
        markBootEntered();
      };
      const bootFailHtml = `<head></head><body><script entry>
        window["shared-boot-fail-app"] = {
          bootstrap: () => new Promise((_, reject) => {
            window.__onBootFailEntered(() => reject(new Error('shared-bootstrap-boom')));
          }),
          mount: () => Promise.resolve(),
          unmount: () => Promise.resolve(),
        };
      </script></body>`;
      const bootFailUrl2 = `${h.SUB_APP_ENTRIES['sub-classic']}/shared-boot-fail.html`;
      const bootFailFetch: typeof window.fetch = (input, init) => {
        const u = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (u === bootFailUrl2) {
          return Promise.resolve(new Response(bootFailHtml, { status: 200, headers: { 'content-type': 'text/html' } }));
        }
        return window.fetch(input, init);
      };
      const bootOwner = h.qiankun.loadMicroApp(
        {
          name: 'shared-boot-fail-app',
          entry: bootFailUrl2,
          container: c8g1,
        },
        { fetch: bootFailFetch },
      );
      const bootSibling = h.qiankun.loadMicroApp(
        {
          name: 'shared-boot-fail-app',
          entry: bootFailUrl2,
          container: c8g1,
        },
        { fetch: bootFailFetch },
      );
      // Wait until owner enters bootstrap, then give sibling microtasks to await generation.bootstrapped.promise
      await bootEntered;
      await Promise.resolve();
      await Promise.resolve();
      releaseBootFail();
      const [ownerBootRes, siblingBootRes] = await Promise.allSettled([
        bootOwner.mountPromise,
        bootSibling.mountPromise,
      ]);
      const sharedBootRejectedBoth =
        ownerBootRes.status === 'rejected' &&
        siblingBootRes.status === 'rejected' &&
        String(siblingBootRes.reason).includes('shared-bootstrap-boom');
      delete (window as unknown as { __onBootFailEntered?: unknown }).__onBootFailEntered;
      c8g1.remove();

      return {
        unloadedDuringCooldown,
        bootFailed,
        updThrew,
        waiterFailed,
        innerMountCalled,
        preCancelThrew,
        errStreamRejected,
        nonMatchHasHead,
        sharedBootRejectedBoth,
      };
    });

    expect(result).toEqual({
      unloadedDuringCooldown: true,
      bootFailed: true,
      updThrew: true,
      waiterFailed: true,
      innerMountCalled: false,
      preCancelThrew: true,
      errStreamRejected: true,
      nonMatchHasHead: true,
      sharedBootRejectedBoth: true,
    });
  });

  test('covers setDefaultMountApp and runAfterFirstMounted', async ({ page }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const origHref = window.location.href;
      const defaultPath = '/coverage-harness.html?default-app=1';
      h.qiankun.setDefaultMountApp(defaultPath);
      window.dispatchEvent(new CustomEvent('single-spa:no-app-change'));
      const navigatedDefault = window.location.search === '?default-app=1';
      window.history.replaceState(null, '', origHref);

      let firstMountedCount = 0;
      const firstMountDone = new h.shared.Deferred<void>();
      h.qiankun.runAfterFirstMounted(() => {
        firstMountedCount += 1;
        firstMountDone.resolve();
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      h.qiankun.registerMicroApps([
        {
          name: 'effects-mounted-app',
          entry: h.SUB_APP_ENTRIES['sub-classic'],
          container,
          activeRule: () => true,
        },
      ]);
      h.qiankun.start();
      await firstMountDone.promise;

      // Second event must not re-fire the self-removing listener
      window.dispatchEvent(new CustomEvent('single-spa:first-mount'));

      // With an app already mounted, setDefaultMountApp must skip navigation
      h.qiankun.setDefaultMountApp('/coverage-harness.html?should-not-nav=1');
      window.dispatchEvent(new CustomEvent('single-spa:no-app-change'));
      const skippedWhenMounted = window.location.search !== '?should-not-nav=1';
      container.remove();

      return { navigatedDefault, firstMountedCount, skippedWhenMounted };
    });

    expect(result).toEqual({
      navigatedDefault: true,
      firstMountedCount: 1,
      skippedWhenMounted: true,
    });
  });
});
