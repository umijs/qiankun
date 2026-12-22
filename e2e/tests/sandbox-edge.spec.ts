import { expect, test } from './test';
import type { CoverageHarness } from '../fixtures/main/src/coverage-harness';

test.describe('sandbox edge cases (real browser)', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/coverage-harness.html');
  });

  test('covers Membrane traps, whitelist, shielded internal globals, descriptors, locked writes, throwing listener, and disposal', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;
      const host = window as unknown as Record<string | symbol, unknown>;

      // Set up host test properties (configurable writable, configurable non-writable, non-configurable getter, shielded __qk_)
      Object.defineProperty(host, '__e2e_host_writable__', {
        value: 'orig-w',
        writable: true,
        configurable: true,
        enumerable: true,
      });
      Object.defineProperty(host, '__e2e_host_readonly__', {
        value: 'orig-ro',
        writable: false,
        configurable: true,
        enumerable: true,
      });
      Object.defineProperty(host, '__e2e_host_nonconfig_getter__', {
        get: () => 'nc-getter-val',
        configurable: false,
        enumerable: true,
      });
      Object.defineProperty(host, '__qk_shielded_probe__', {
        value: 'secret-internal',
        writable: true,
        configurable: true,
        enumerable: true,
      });

      const controller = h.sandbox.createSandbox('membrane-edge', {
        globals: {
          __e2e_desc_global__: {
            get: () => 'desc-val',
            configurable: true,
            enumerable: true,
          },
          __e2e_plain_global__: 'plain-val',
        },
      });
      await controller.mount();

      const proxy = controller.instance.globalThis as unknown as Record<string | symbol, unknown>;
      const modEvents: PropertyKey[] = [];
      const unsubGood = controller.instance.onGlobalSet((p) => modEvents.push(p));
      // A throwing modification listener must not break assignments
      const unsubBad = controller.instance.onGlobalSet(() => {
        throw new Error('listener boom');
      });

      try {
        // 1. Whitelist read & write (System escapes to host window)
        proxy.System = 'sys-val';
        const whitelistHostVal = host.System;
        const whitelistReadVal = proxy.System;
        delete host.System;

        // 2. Shielded __qk_ internal global: get/has/descriptor/ownKeys hide it; writing creates own prop
        const shieldedGet = proxy.__qk_shielded_probe__;
        const shieldedHas = '__qk_shielded_probe__' in proxy;
        const shieldedDesc = Object.getOwnPropertyDescriptor(proxy, '__qk_shielded_probe__');
        const ownKeysBefore = Reflect.ownKeys(proxy);
        const shieldedHiddenInOwnKeys = !ownKeysBefore.includes('__qk_shielded_probe__');
        proxy.__qk_shielded_probe__ = 'app-own-qk';
        const shieldedAfterWrite = proxy.__qk_shielded_probe__;
        const hostShieldedIntact = host.__qk_shielded_probe__;

        // 3. Configurable writable vs non-writable host property writes
        proxy.__e2e_host_writable__ = 'sandbox-w';
        const writableRead = proxy.__e2e_host_writable__;
        const hostWritableIntact = host.__e2e_host_writable__;

        proxy.__e2e_host_readonly__ = 'ignored-ro';
        const readonlyRead = proxy.__e2e_host_readonly__;

        // 4. Non-configurable getter property on host: getOwnPropertyDescriptor + set + deleteProperty
        const ncDesc = Object.getOwnPropertyDescriptor(proxy, '__e2e_host_nonconfig_getter__');
        const ncVal = proxy.__e2e_host_nonconfig_getter__;
        try {
          proxy.__e2e_host_nonconfig_getter__ = 'x';
        } catch {
          // getter-only non-configurable throws on assign in strict mode
        }

        // 5. getOwnPropertyDescriptor on target, host configurable, and missing
        const targetDesc = Object.getOwnPropertyDescriptor(proxy, '__e2e_host_writable__');
        const hostConfDesc = Object.getOwnPropertyDescriptor(proxy, '__e2e_host_readonly__');
        const missingDesc = Object.getOwnPropertyDescriptor(proxy, '__e2e_nonexistent_prop__');

        // 6. defineProperty on host-originated configurable prop (descriptorTargetMap === 'globalContext') and fresh target prop
        Object.defineProperty(proxy, '__e2e_host_readonly__', {
          value: 'redefined-ro',
          writable: true,
          configurable: true,
        });
        const redefinedOnHost = host.__e2e_host_readonly__;
        Object.defineProperty(proxy, '__e2e_defined_local__', {
          value: 'local-def',
          writable: true,
          configurable: true,
        });
        const definedLocal = proxy.__e2e_defined_local__;

        // 7. deleteProperty on own prop, missing prop, and non-configurable host prop
        const delOwn = delete proxy.__e2e_defined_local__;
        const delMissing = delete proxy.__e2e_never_existed__;
        let delNcThrew = false;
        try {
          delete proxy.__e2e_host_nonconfig_getter__;
        } catch {
          delNcThrew = true;
        }

        // 8. getPrototypeOf (`instanceof Window`), descriptor global, plain global
        const isWindowInstance = proxy instanceof Window;
        const descGlobalVal = proxy.__e2e_desc_global__;
        const plainGlobalVal = proxy.__e2e_plain_global__;

        // 9. Locked writes after unmount (ignored without throwing)
        unsubGood();
        unsubBad();
        await controller.unmount();
        proxy.__e2e_while_locked__ = 'ignored-locked';
        const lockedNotWritten = proxy.__e2e_while_locked__;

        // 10. Disposal revokes proxy
        await controller.dispose();
        let disposedReadThrew = false;
        try {
          void proxy.document;
        } catch {
          disposedReadThrew = true;
        }

        return {
          whitelistHostVal,
          whitelistReadVal,
          shieldedGet,
          shieldedHas,
          shieldedDesc,
          shieldedHiddenInOwnKeys,
          shieldedAfterWrite,
          hostShieldedIntact,
          writableRead,
          hostWritableIntact,
          readonlyRead,
          hasNcDesc: !!ncDesc,
          ncVal,
          hasTargetDesc: !!targetDesc,
          hasHostConfDesc: !!hostConfDesc,
          missingDesc,
          redefinedOnHost,
          definedLocal,
          delOwn,
          delMissing,
          delNcThrew,
          isWindowInstance,
          descGlobalVal,
          plainGlobalVal,
          lockedNotWritten,
          disposedReadThrew,
          modCount: modEvents.length,
        };
      } finally {
        delete host.__e2e_host_writable__;
        delete host.__e2e_host_readonly__;
        delete host.__qk_shielded_probe__;
      }
    });

    expect(result).toMatchObject({
      whitelistHostVal: 'sys-val',
      whitelistReadVal: 'sys-val',
      shieldedGet: undefined,
      shieldedHas: false,
      shieldedDesc: undefined,
      shieldedHiddenInOwnKeys: true,
      shieldedAfterWrite: 'app-own-qk',
      hostShieldedIntact: 'secret-internal',
      writableRead: 'sandbox-w',
      hostWritableIntact: 'orig-w',
      readonlyRead: 'orig-ro',
      hasNcDesc: true,
      ncVal: 'nc-getter-val',
      hasTargetDesc: true,
      hasHostConfDesc: true,
      missingDesc: undefined,
      redefinedOnHost: 'redefined-ro',
      definedLocal: 'local-def',
      delOwn: true,
      delMissing: true,
      isWindowInstance: true,
      descGlobalVal: 'desc-val',
      plainGlobalVal: 'plain-val',
      lockedNotWritten: undefined,
      disposedReadThrew: true,
    });
    expect(result.modCount).toBeGreaterThan(0);
  });

  test('covers Compartment APIs, StandardSandbox iframe parent, controller conflicts/rollbacks, and container preparation', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // 1. Direct Compartment with default options, transforms, load/import, evaluateScript cancel on dispose, and disposed errors
      const comp = new h.sandbox.Compartment({
        transforms: [(src) => src.replace('__PLACEHOLDER__', '42')],
        modules: {
          'http://comp.local/ns.js': { namespace: { answer: 42 } },
        },
      });
      comp.defineUnshadowableGlobals({ __UNSHADOW__: { value: 1, configurable: true } });
      // Redefining an existing unshadowable global hits filter branch
      comp.defineUnshadowableGlobals(() => ({ __UNSHADOW__: { value: 2, configurable: true } }));
      await comp.load('http://comp.local/ns.js');
      const ns = await comp.import('http://comp.local/ns.js');

      const transformed = comp.transformClassicScript('window.__X__ = __PLACEHOLDER__;', 'test.js');
      const transformedNoUrl = comp.transformClassicScript('1 + 1');

      // Pending classic evaluation cancelled when dispose() runs synchronously
      const evalPromise = comp.evaluateScript('window.__PENDING__ = 1;', { sourceURL: 'pending.js' });
      comp.dispose();
      // Second dispose() is a no-op
      comp.dispose();
      // preloadModule on disposed compartment is a no-op
      comp.preloadModule('http://comp.local/mod.js');

      let cancelEvalCode = '';
      try {
        await evalPromise;
      } catch (e) {
        cancelEvalCode = (e as { code?: string }).code ?? String(e);
      }

      let disposedTransformCode = '';
      try {
        comp.transformClassicScript('1');
      } catch (e) {
        disposedTransformCode = (e as { code?: string }).code ?? String(e);
      }

      // Evaluate script error when head.appendChild throws
      const comp2 = new h.sandbox.Compartment({
        name: 'err-eval',
        globals: {
          document: {
            head: {
              appendChild: () => {
                throw new Error('append-boom');
              },
            },
          },
        },
      });
      let evalAppendErr = '';
      try {
        await comp2.evaluateScript('1');
      } catch (e) {
        evalAppendErr = (e as Error).message;
      }
      comp2.dispose();

      // 2. StandardSandbox inside a same-origin iframe (incubatorContext !== incubatorContext.parent)
      const iframe = document.createElement('iframe');
      document.body.appendChild(iframe);
      const iframeSandbox = new h.sandbox.StandardSandbox('iframe-sb', {}, iframe.contentWindow as WindowProxy);
      const parentIsHost = iframeSandbox.globalThis.parent === window && iframeSandbox.globalThis.top === window;
      iframeSandbox.dispose();
      iframe.remove();

      // 3. Conflicting importHook + loadHook throws module-hooks-conflict
      let hookConflictCode = '';
      try {
        h.sandbox.createSandbox('hook-conflict', {
          importHook: () => Promise.resolve({ namespace: {} }),
          loadHook: () => Promise.resolve({ namespace: {} }),
        });
      } catch (e) {
        hookConflictCode = (e as { code?: string }).code ?? String(e);
      }

      // 4. Controller mount conflicts, concurrent unmount, plugin mount rollback, free error, dispose error, post-dispose calls
      const c = document.createElement('div');
      document.body.appendChild(c);
      let failMount = true;
      let freeError = false;
      const sb = h.sandbox.createSandbox('ctrl-edge', {
        container: c,
        plugins: [
          {
            name: 'flaky-plugin',
            bootstrap: () => () => {
              if (freeError) throw new Error('bootstrap-free-boom');
              return () => Promise.resolve();
            },
            mount: async () => {
              if (failMount) throw new Error('mount-plugin-boom');
              return () => {
                if (freeError) throw new Error('mount-free-boom');
                return () => Promise.resolve();
              };
            },
            dispose: () => {
              throw new Error('plugin-dispose-boom');
            },
          },
        ],
      });

      let mountRollbackErr = '';
      try {
        await sb.mount(c);
      } catch (e) {
        mountRollbackErr = (e as Error).message;
      }

      // Now succeed mount, then trigger already-mounted conflict
      failMount = false;
      await sb.mount(c);
      let alreadyMountedConflict = '';
      try {
        await sb.mount(c);
      } catch (e) {
        alreadyMountedConflict = (e as { code?: string }).code ?? String(e);
      }

      // Concurrent unmount calls return same promise; mount while unmounting conflicts
      const u1 = sb.unmount();
      const u2 = sb.unmount();
      let mountWhileUnmounting = '';
      try {
        await sb.mount(c);
      } catch (e) {
        mountWhileUnmounting = (e as { code?: string }).code ?? String(e);
      }
      await Promise.all([u1, u2]);

      // Remount, arm freeError, dispose surfaces first error
      await sb.mount(c);
      freeError = true;
      let disposeErr = '';
      try {
        await sb.dispose();
      } catch (e) {
        disposeErr = (e as Error).message;
      }
      // Post-dispose controller calls
      let postDisposeTransformCode = '';
      try {
        sb.nodeTransformer(document.createElement('div'), { fetch: window.fetch.bind(window) });
      } catch (e) {
        postDisposeTransformCode = (e as { code?: string }).code ?? String(e);
      }
      let postDisposeMountCode = '';
      try {
        await sb.mount(c);
      } catch (e) {
        postDisposeMountCode = (e as { code?: string }).code ?? String(e);
      }
      await sb.unmount(); // resolves no-op after dispose
      await sb.dispose(); // resolves no-op after dispose
      c.remove();

      // 5. prepareSandboxContainer: pre-existing unmanaged head, original data-name restoration, shared multi-owner cleanup, idempotent double cleanup
      const cPrep1 = document.createElement('div');
      cPrep1.setAttribute('data-name', 'host-orig');
      cPrep1.innerHTML = '<qiankun-head></qiankun-head>';
      document.body.appendChild(cPrep1);
      const p1 = h.sandbox.prepareSandboxContainer(cPrep1, 'app-a');
      const p2 = h.sandbox.prepareSandboxContainer(cPrep1, 'app-b');
      const nameDuringB = cPrep1.dataset.name;
      p1.cleanup(); // non-current owner cleanup leaves app-b
      p1.cleanup(); // idempotent double cleanup
      const nameAfterACleanup = cPrep1.dataset.name;
      p2.cleanup(); // restores original data-name, keeps unmanaged head
      const nameRestored = cPrep1.getAttribute('data-name');
      const unmanagedHeadKept = cPrep1.querySelector('qiankun-head') !== null;
      cPrep1.remove();

      const cPrep2 = document.createElement('div');
      document.body.appendChild(cPrep2);
      const q1 = h.sandbox.prepareSandboxContainer(cPrep2, 'owner-1');
      const q2 = h.sandbox.prepareSandboxContainer(cPrep2, 'owner-2');
      q2.cleanup(); // restores owner-1 name, head kept for owner-1
      const nameBackToOwner1 = cPrep2.dataset.name;
      const headStillThere = cPrep2.querySelector('qiankun-head') !== null;
      q1.cleanup(); // removes head & data-name
      const headRemoved = cPrep2.querySelector('qiankun-head') === null;
      cPrep2.remove();

      return {
        nsAnswer: ns.answer,
        transformedHas42: transformed.includes('42') && transformed.includes('//# sourceURL=test.js'),
        transformedNoUrlOk: !transformedNoUrl.includes('//# sourceURL='),
        cancelEvalCode,
        disposedTransformCode,
        evalAppendErr,
        parentIsHost,
        hookConflictCode,
        mountRollbackErr,
        alreadyMountedConflict,
        mountWhileUnmounting,
        disposeErr,
        postDisposeTransformCode,
        postDisposeMountCode,
        nameDuringB,
        nameAfterACleanup,
        nameRestored,
        unmanagedHeadKept,
        nameBackToOwner1,
        headStillThere,
        headRemoved,
      };
    });

    expect(result).toEqual({
      nsAnswer: 42,
      transformedHas42: true,
      transformedNoUrlOk: true,
      cancelEvalCode: 'compartment-disposed',
      disposedTransformCode: 'compartment-disposed',
      evalAppendErr: 'append-boom',
      parentIsHost: true,
      hookConflictCode: 'module-hooks-conflict',
      mountRollbackErr: 'mount-plugin-boom',
      alreadyMountedConflict: 'sandbox-mount-conflict',
      mountWhileUnmounting: 'sandbox-mount-conflict',
      disposeErr: 'mount-free-boom',
      postDisposeTransformCode: 'compartment-disposed',
      postDisposeMountCode: 'compartment-disposed',
      nameDuringB: 'app-b',
      nameAfterACleanup: 'app-b',
      nameRestored: 'host-orig',
      unmanagedHeadKept: true,
      nameBackToOwner1: 'owner-1',
      headStillThere: true,
      headRemoved: true,
    });
  });

  test('covers windowListener, historyListener, and dynamicAppend edge cases (insertAdjacentElement, CSSOM, detached script, hint link, custom transformer)', async ({
    page,
  }) => {
    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // 1. historyListener with window.g_history
      const activeHistoryListeners: Array<() => void> = [];
      let historyUnlistenCalls = 0;
      const origGHistory = (window as unknown as { g_history?: unknown }).g_history;
      const gHistory = {
        listen: (fn: () => void) => {
          activeHistoryListeners.push(fn);
          return () => {
            historyUnlistenCalls += 1;
            const idx = activeHistoryListeners.indexOf(fn);
            if (idx >= 0) activeHistoryListeners.splice(idx, 1);
          };
        },
      };
      (window as unknown as { g_history?: unknown }).g_history = gHistory;

      const histSb = h.sandbox.createSandbox('history-sb');
      await histSb.mount();
      const fnManual = () => {};
      const fnLeaked = () => {};
      const unlistenManual = gHistory.listen(fnManual);
      unlistenManual(); // explicit unlisten hits L31-35
      gHistory.listen(fnLeaked); // leaked -> freed on unmount, rebuilt on remount!
      await histSb.unmount();
      const countAfterUnmount = activeHistoryListeners.length;
      await histSb.mount();
      const countAfterRemount = activeHistoryListeners.length;
      await histSb.dispose();
      if (origGHistory === undefined) {
        delete (window as unknown as { g_history?: unknown }).g_history;
      } else {
        (window as unknown as { g_history?: unknown }).g_history = origGHistory;
      }

      // 2. windowListener: once:true, duplicate listener, null/boolean options, removing non-existent listener
      const wlSb = h.sandbox.createSandbox('wl-sb');
      await wlSb.mount();
      const wlWin = wlSb.instance.globalThis;
      let onceHits = 0;
      let dupHits = 0;
      const onceFn = () => {
        onceHits += 1;
      };
      const dupFn = () => {
        dupHits += 1;
      };
      wlWin.addEventListener('e2e-once-evt', onceFn, { once: true });
      wlWin.addEventListener('e2e-dup-evt', dupFn, true);
      wlWin.addEventListener('e2e-dup-evt', dupFn, true); // duplicate ignored
      wlWin.addEventListener('e2e-null-evt', dupFn, null as unknown as AddEventListenerOptions);
      wlWin.removeEventListener('e2e-never-added', onceFn); // not in cache
      window.dispatchEvent(new Event('e2e-once-evt'));
      window.dispatchEvent(new Event('e2e-once-evt'));
      window.dispatchEvent(new Event('e2e-dup-evt'));
      await wlSb.dispose();

      // 3. dynamicAppend: insertAdjacentElement (all 4 positions + non-hijacking div), CSSOM on host vs sandbox style,
      // documentView non-fn setters & default prop set, dynamic sync external script, detached script, hint link, custom transformer returning new node, container-head-missing
      const c = document.createElement('div');
      document.body.appendChild(c);
      const domSb = h.sandbox.createSandbox('dom-edge-sb', {
        container: c,
        styleIsolation: true,
        assetBaseURI: `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`,
        nodeTransformer: <T extends Node>(node: T, opts: Parameters<typeof h.shared.transpileAssets>[2]): T => {
          if (node instanceof HTMLStyleElement && node.dataset.cloneReplace === '1') {
            const replacement = document.createElement('style');
            replacement.textContent = node.textContent;
            return h.shared.transpileAssets(
              replacement,
              `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`,
              opts,
            ) as unknown as T;
          }
          return h.shared.transpileAssets(node, `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`, opts);
        },
      });
      await domSb.mount(c);
      const sDoc = domSb.instance.globalThis.document;
      const vHead = c.querySelector('qiankun-head')!;

      // documentView non-function createElement/querySelector assignment + arbitrary property assignment
      const sDocRec = sDoc as unknown as Record<string, unknown>;
      const origTitle = document.title;
      sDocRec.createElement = 'not-a-fn';
      sDocRec.querySelector = 'not-a-fn';
      sDoc.title = 'e2e-sandbox-title';
      const titleSet = document.title === 'e2e-sandbox-title';
      document.title = origTitle;
      sDocRec.createElement = undefined;
      sDocRec.querySelector = undefined;

      // insertAdjacentElement: afterbegin, beforeend, beforebegin, afterend, and non-hijacking div
      const sAfterBegin = sDoc.createElement('style');
      sAfterBegin.textContent = '.ab { color: rgb(1, 2, 3); }';
      vHead.insertAdjacentElement('afterbegin', sAfterBegin);

      const sBeforeEnd = sDoc.createElement('style');
      sBeforeEnd.textContent = '.be { color: rgb(4, 5, 6); }';
      vHead.insertAdjacentElement('beforeend', sBeforeEnd);

      const sBeforeBegin = sDoc.createElement('style');
      sBeforeBegin.textContent = '.bb { color: rgb(7, 8, 9); }';
      sBeforeEnd.insertAdjacentElement('beforebegin', sBeforeBegin);

      const sAfterEnd = sDoc.createElement('style');
      sAfterEnd.textContent = '.ae { color: rgb(10, 11, 12); }';
      sBeforeEnd.insertAdjacentElement('afterend', sAfterEnd);

      const plainDiv = document.createElement('div');
      vHead.insertAdjacentElement('beforeend', plainDiv);

      // Custom transformer returning a brand-new style element (L323-324)
      const sClone = sDoc.createElement('style');
      sClone.dataset.cloneReplace = '1';
      sClone.textContent = '.cloned { color: rgb(13, 14, 15); }';
      vHead.appendChild(sClone);

      // Non-stylesheet hint link (rel="preload") -> hits L300-305 without entering stylesheet ledger
      const hintLink = sDoc.createElement('link');
      hintLink.rel = 'preload';
      hintLink.as = 'style';
      hintLink.href = 'style.css';
      vHead.appendChild(hintLink);

      // Host <style> CSSStyleSheet.insertRule (no sandbox owner -> L624 native fallback)
      const hostStyle = document.createElement('style');
      document.head.appendChild(hostStyle);
      hostStyle.sheet!.insertRule('.host-plain { color: red; }', 0);
      const hostRuleCount = hostStyle.sheet!.cssRules.length;
      hostStyle.remove();

      // Non-function overrides on proxied document.createElement / querySelector (forStandardSandbox.ts L300, L314)
      (sDoc as unknown as Record<string, unknown>).createElement = 'non-fn-create';
      const nonFnCreate = sDoc.createElement;
      (sDoc as unknown as Record<string, unknown>).createElement = null;
      (sDoc as unknown as Record<string, unknown>).querySelector = 'non-fn-query';
      const nonFnQuery = sDoc.querySelector;
      (sDoc as unknown as Record<string, unknown>).querySelector = null;
      void nonFnCreate;
      void nonFnQuery;

      // Dynamic external sync script (non-async src -> externalSyncMode L379, L390, L424-425)
      const dynSyncScript = sDoc.createElement('script');
      dynSyncScript.src = `${h.SUB_APP_ENTRIES['sub-classic']}/vendor.js`;
      await new Promise<void>((resolve, reject) => {
        dynSyncScript.onload = () => resolve();
        dynSyncScript.onerror = () => reject(new Error('dynSyncScript failed'));
        vHead.appendChild(dynSyncScript);
      });

      // Styled-components-like empty style with CSSOM rule -> survives unmount + remount (rebuildCSSRules L495-504)
      const cssomStyle = sDoc.createElement('style');
      vHead.appendChild(cssomStyle);
      cssomStyle.sheet!.insertRule('.cssom-dyn { color: rgb(20, 30, 40); }', 0);
      await domSb.unmount();
      await domSb.mount(c);
      const cssomRebuiltRule = Array.from(c.querySelectorAll('style'))
        .flatMap((s) => Array.from(s.sheet?.cssRules ?? []).map((r) => r.cssText))
        .some((t) => t.includes('cssom-dyn'));

      // Removing a non-hijacking child & removing a hijacking element not contained in vHead (L456, L462, L475)
      vHead.removeChild(plainDiv);
      const strayStyle = sDoc.createElement('style');
      let removeStrayThrew = false;
      try {
        vHead.removeChild(strayStyle);
      } catch {
        removeStrayThrew = true;
      }

      // Dynamic script appended to a DETACHED container (L407-413, L420)
      c.remove();
      const detachedScript = sDoc.createElement('script');
      detachedScript.textContent = 'window.__DETACHED_SCRIPT_RAN__ = true;';
      vHead.appendChild(detachedScript);
      const detachedScriptRan = (domSb.instance.globalThis as unknown as Record<string, unknown>)
        .__DETACHED_SCRIPT_RAN__;
      detachedScript.remove();

      // Re-mount on a container WITHOUT <qiankun-head> throws container-head-missing (L180-181)
      await domSb.unmount();
      const headlessContainer = document.createElement('div');
      document.body.appendChild(headlessContainer);
      const headlessSb = h.sandbox.createSandbox('headless-sb', {
        container: headlessContainer,
        provisionContainerHead: false,
      });
      let headlessErrCode = '';
      try {
        await headlessSb.mount(headlessContainer);
        void headlessSb.instance.globalThis.document.head;
      } catch (e) {
        headlessErrCode = (e as { code?: string }).code ?? String(e);
      }
      await headlessSb.dispose();
      headlessContainer.remove();
      await domSb.dispose();

      return {
        historyUnlistenCalls,
        countAfterUnmount,
        countAfterRemount,
        onceHits,
        dupHits,
        titleSet,
        hostRuleCount,
        cssomRebuiltRule,
        removeStrayThrew,
        detachedScriptRan,
        headlessErrCode,
      };
    });

    expect(result).toEqual({
      historyUnlistenCalls: 3,
      countAfterUnmount: 0,
      countAfterRemount: 1,
      onceHits: 1,
      dupHits: 1,
      titleSet: true,
      hostRuleCount: 1,
      cssomRebuiltRule: true,
      removeStrayThrew: true,
      detachedScriptRan: true,
      headlessErrCode: 'container-head-missing',
    });
  });

  test('covers remaining compartment, membrane, utils, container, and dynamicAppend branches', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __QIANKUN_DEVELOPMENT__?: boolean }).__QIANKUN_DEVELOPMENT__ = true;
    });
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // 1. Compartment: evaluateScript onload, onerror (with & without sourceURL), non-Error append throw, registerImportMap, globalModifications
      const c1 = new h.sandbox.StandardSandbox('comp-eval-edge');
      await c1.evaluateScript('window.__COMP_EVAL_OK__ = 7;', { sourceURL: 'eval-ok.js' });
      const evalOk = (c1.globalThis as unknown as Record<string, unknown>).__COMP_EVAL_OK__ === 7;
      const modsSize = (c1 as unknown as { globalModifications: Map<PropertyKey, unknown> }).globalModifications.size;
      c1.registerImportMap('{"imports":{}}', window.location.href);
      c1.dispose();

      // onerror with sourceURL and without sourceURL
      const makeErrComp = (mode: 'onerror' | 'throw-string') =>
        new h.sandbox.Compartment({
          name: `comp-${mode}`,
          globals: {
            document: {
              head: {
                appendChild: (el: HTMLScriptElement) => {
                  if (mode === 'throw-string') {
                    // eslint-disable-next-line @typescript-eslint/only-throw-error
                    throw 'string-append-boom';
                  }
                  queueMicrotask(() => el.onerror?.(new Event('error')));
                  return el;
                },
              },
            },
          },
        });
      const cErr1 = makeErrComp('onerror');
      let errWithUrl = '';
      try {
        await cErr1.evaluateScript('1', { sourceURL: 'bad.js' });
      } catch (e) {
        errWithUrl = (e as Error).message;
      }
      let errWithoutUrl = '';
      try {
        await cErr1.evaluateScript('1');
      } catch (e) {
        errWithoutUrl = (e as Error).message;
      }
      cErr1.dispose();

      const cErr2 = makeErrComp('throw-string');
      let errFromStr = '';
      try {
        await cErr2.evaluateScript('1');
      } catch (e) {
        errFromStr = (e as Error).message;
      }
      cErr2.dispose();

      // 2. Membrane: defineProperty & deleteProperty on non-configurable host props (value + getter accessor), failed defineProperty, locked defineProperty
      const iframe = document.createElement('iframe');
      document.body.appendChild(iframe);
      const iWin = iframe.contentWindow as WindowProxy & Record<string, unknown>;
      Object.defineProperty(iWin, '__nonConfVal__', { value: 'v1', configurable: false, writable: false });
      Object.defineProperty(iWin, '__nonConfGetter__', {
        get: () => 'g1',
        configurable: false,
      });
      Object.defineProperty(iWin, '__nonConfDel__', { value: 'd1', configurable: false, writable: false });
      // Assign test functions onto native global prop names of the throwaway iframe so Membrane routes them to rebindTarget2Fn
      const fnNoToString = function fnNoToString() {
        return 1;
      };
      const fnPlainToString = function fnPlainToString() {
        return 3;
      };
      Object.defineProperty(fnPlainToString, 'toString', { value: () => 'plain-str', configurable: true });
      const fnBoundNameWithProto = function fnBoundNameWithProto() {
        return 5;
      };
      Object.defineProperty(fnBoundNameWithProto, 'name', { value: 'bound fakeWithProto' });
      Object.assign(iWin, {
        alert: fnNoToString,
        confirm: fnPlainToString,
        prompt: fnBoundNameWithProto,
      });

      const memSb = new h.sandbox.StandardSandbox('mem-nonconf-sb', {}, iWin);
      const memWin = memSb.globalThis as unknown as Record<string, unknown>;
      const defFail = Reflect.defineProperty(memWin, '__nonConfVal__', { value: 'v2' });
      const defGetterFail = Reflect.defineProperty(memWin, '__nonConfGetter__', { value: 'g2' });
      let delNonConf = false;
      try {
        delNonConf = Reflect.deleteProperty(memWin, '__nonConfDel__');
      } catch {
        delNonConf = false;
      }
      memSb.inactive(); // lock membrane -> defineProperty while locked
      Reflect.defineProperty(memWin, '__lockedDef__', { value: 9, configurable: true });
      memSb.active();
      // First read alert while toString is valid so isConstructable caches regex result, then null out toString and read with a new receiver (hits core/utils.ts L91 false!)
      void memWin.alert;
      Object.defineProperty(fnNoToString, 'toString', { value: null, configurable: true });
      const nullRecvFn = Reflect.get(memWin, 'alert', null) as () => number;
      // Pass a function as receiver (hits isWeakKey typeof value === 'function' -> L14!) and own toString (hits L93 & L96!)
      const fnRecvConfirm = Reflect.get(memWin, 'confirm', () => {}) as () => number;
      const plainToStr = fnRecvConfirm.toString();
      const boundNameWithProtoVal = (memWin.prompt as () => number)();
      memSb.dispose();
      iframe.remove();

      // 3. Sandbox controller: JS-only mount/unmount + nodeTransformer without container (L332), sandbox.dispose() throwing (L167), mount()+dispose() race (L574)
      const jsOnlySb = h.sandbox.createSandbox('js-only-edge');
      jsOnlySb.nodeTransformer(document.createElement('div'), { fetch: window.fetch.bind(window) });
      await jsOnlySb.mount();
      await jsOnlySb.unmount();
      await jsOnlySb.dispose();

      const throwDisposeSb = h.sandbox.createSandbox('throw-sb-dispose');
      (throwDisposeSb.instance as { dispose: () => void }).dispose = () => {
        throw new Error('inner-sandbox-dispose-boom');
      };
      let innerDisposeErr = '';
      try {
        await throwDisposeSb.dispose();
      } catch (e) {
        innerDisposeErr = (e as Error).message;
      }

      let releaseSlowPlugin!: () => void;
      let markSlowMountEntered!: () => void;
      const slowMountEntered = new Promise<void>((r) => {
        markSlowMountEntered = r;
      });
      const slowMountSb = h.sandbox.createSandbox('slow-mount-race', {
        plugins: [
          {
            name: 'slow-mount',
            mount: async () => {
              await new Promise<void>((r) => {
                releaseSlowPlugin = r;
                markSlowMountEntered();
              });
              return () => () => Promise.resolve();
            },
          },
        ],
      });
      const mountRaceP = slowMountSb.mount();
      await slowMountEntered;
      const disposeRaceP = slowMountSb.dispose();
      releaseSlowPlugin();
      await mountRaceP.catch(() => undefined);
      await disposeRaceP;

      // 4. container.ts: double-cleanup, external head removal, state replacement for both head & name
      const cc = document.createElement('div');
      document.body.appendChild(cc);
      const p1 = h.sandbox.prepareSandboxContainer(cc, 'owner-a');
      const p2 = h.sandbox.prepareSandboxContainer(cc, 'owner-b');
      // double cleanup on p2 (second owner) & p1 (first owner)
      p2.cleanup();
      p2.cleanup();
      // remove head externally before p1 cleans up
      cc.querySelector('qiankun-head')?.remove();
      p1.cleanup();
      p1.cleanup();
      // now re-prepare after removal so a fresh state replaces old state; test stale cleanup when head replaced
      const p3 = h.sandbox.prepareSandboxContainer(cc, 'owner-c');
      const p4 = h.sandbox.prepareSandboxContainer(cc, 'owner-d');
      p3.cleanup(); // owners.size > 0 -> returns early
      cc.querySelector('qiankun-head')?.remove();
      p4.cleanup(); // head.parentNode !== container -> skips removeChild
      // Test namePreparationStates currentState !== state and double cleanup
      const p5 = h.sandbox.prepareSandboxContainer(cc, 'owner-e');
      p5.cleanup();
      p5.cleanup();
      cc.remove();

      // 5. dynamicAppend/forStandardSandbox.ts & common.ts remaining branches
      // 5a. container-required error when container getter returns undefined
      let contRequiredCode = '';
      try {
        const noContainerSb = h.sandbox.createSandbox('no-cont-sb', {
          container: () => undefined as unknown as HTMLElement,
          provisionContainerHead: false,
        });
        await noContainerSb.dispose();
      } catch (e) {
        contRequiredCode = (e as { code?: string }).code ?? String(e);
      }

      // 5b. Unmounted disposeStandardSandbox (dispose before mount -> L770 !config)
      const unmountedDomC = document.createElement('div');
      const unmountedDomSb = h.sandbox.createSandbox('unmounted-dom-sb', { container: unmountedDomC });
      await unmountedDomSb.dispose();

      // 5c. Headless MutationObserver: non-head div first (L422 false), then head after another sandbox took ownership (L423 false & L188 false)
      const sharedC = document.createElement('div');
      document.body.appendChild(sharedC);
      const obsSbA = h.sandbox.createSandbox('obs-sb-a', { container: sharedC, provisionContainerHead: false });
      const obsSbB = h.sandbox.createSandbox('obs-sb-b', { container: sharedC, provisionContainerHead: false });
      await obsSbA.mount(sharedC);
      sharedC.appendChild(document.createElement('div')); // triggers observer with headElement === null (L422 false)
      await Promise.resolve();
      await obsSbB.mount(sharedC); // takes containerOwners ownership
      const lateHead = document.createElement('qiankun-head');
      sharedC.insertBefore(lateHead, sharedC.firstChild); // triggers obsSbA observer when owner !== obsSbA (L423 false)
      await Promise.resolve();
      void obsSbA.instance.globalThis.document.head; // L188 false branch
      await obsSbA.dispose();
      await obsSbB.dispose();
      sharedC.remove();

      // 5d. Host monkey-patch preservation (L460, L463, L529, L532, L602, L642, L693, L694)
      const origObserve = MutationObserver.prototype.observe;
      const origCompare = Node.prototype.compareDocumentPosition;
      const origInsertAdj = Element.prototype.insertAdjacentElement;
      const origInsertRule = CSSStyleSheet.prototype.insertRule;
      const origStyleTextDesc = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'textContent');
      const hostOwnTextDesc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent')!;
      // Install own textContent descriptor BEFORE mount to cover L694 if (original) true branch
      Object.defineProperty(HTMLStyleElement.prototype, 'textContent', { ...hostOwnTextDesc, configurable: true });
      const mpC = document.createElement('div');
      document.body.appendChild(mpC);
      const mpSb = h.sandbox.createSandbox('monkey-preserve-sb', { container: mpC, styleIsolation: true });
      await mpSb.mount(mpC);
      const mpHead = mpC.querySelector('qiankun-head')!;
      // Save qiankun-patched refs and wrap every one with a host wrapper so unpatch preserves them
      const qkInsertBefore = mpHead.insertBefore;
      const qkRemoveChild = mpHead.removeChild;
      const qkObserve = MutationObserver.prototype.observe;
      const qkCompare = Node.prototype.compareDocumentPosition;
      const qkInsertAdj = Element.prototype.insertAdjacentElement;
      const qkInsertRule = CSSStyleSheet.prototype.insertRule;
      mpHead.insertBefore = function wrappedInsertBefore<T extends Node>(this: Node, n: T, r: Node | null): T {
        return qkInsertBefore.call(this, n, r) as T;
      };
      mpHead.removeChild = function wrappedRemoveChild<T extends Node>(this: Node, n: T): T {
        return qkRemoveChild.call(this, n) as T;
      };
      MutationObserver.prototype.observe = function wrappedObserve(
        this: MutationObserver,
        t: Node,
        o?: MutationObserverInit,
      ) {
        return qkObserve.call(this, t, o);
      };
      Node.prototype.compareDocumentPosition = function wrappedCompare(this: Node, o: Node) {
        return qkCompare.call(this, o);
      };
      Element.prototype.insertAdjacentElement = function wrappedInsertAdj(
        this: Element,
        w: InsertPosition,
        el: Element,
      ) {
        return qkInsertAdj.call(this, w, el);
      };
      CSSStyleSheet.prototype.insertRule = function wrappedInsertRule(this: CSSStyleSheet, r: string, i?: number) {
        return qkInsertRule.call(this, r, i);
      };
      // Delete own innerHTML descriptor while mounted so unpatch hits getOwnPropertyDescriptor === undefined (L701)
      Reflect.deleteProperty(HTMLStyleElement.prototype, 'innerHTML');
      await mpSb.dispose();
      // Restore all real native prototypes cleanly
      MutationObserver.prototype.observe = origObserve;
      Node.prototype.compareDocumentPosition = origCompare;
      Element.prototype.insertAdjacentElement = origInsertAdj;
      CSSStyleSheet.prototype.insertRule = origInsertRule;
      Reflect.deleteProperty(HTMLStyleElement.prototype, 'innerHTML');
      if (origStyleTextDesc) {
        Object.defineProperty(HTMLStyleElement.prototype, 'textContent', origStyleTextDesc);
      } else {
        Reflect.deleteProperty(HTMLStyleElement.prototype, 'textContent');
      }
      mpC.remove();

      return {
        evalOk,
        modsSize,
        errWithUrl: errWithUrl.includes('bad.js'),
        errWithoutUrl: errWithoutUrl.endsWith('classic script'),
        errFromStr,
        defFail,
        defGetterFail,
        delNonConf,
        nullRecvFn: typeof nullRecvFn === 'function' && nullRecvFn() === 1,
        plainToStr,
        boundNameWithProtoVal,
        innerDisposeErr,
        contRequiredCode,
      };
    });

    expect(result).toEqual({
      evalOk: true,
      modsSize: 1,
      errWithUrl: true,
      errWithoutUrl: true,
      errFromStr: 'string-append-boom',
      defFail: false,
      defGetterFail: false,
      delNonConf: false,
      nullRecvFn: true,
      plainToStr: 'plain-str',
      boundNameWithProtoVal: 5,
      innerDisposeErr: 'inner-sandbox-dispose-boom',
      contRequiredCode: 'container-required',
    });
  });

  test('covers dynamicAppend common/forStandardSandbox edge cases (body styles, replay order, link onerror, detached nodes, prototype restore)', async ({
    page,
  }) => {
    await page.goto('/coverage-harness.html');

    const result = await page.evaluate(async () => {
      const h = window.__QIANKUN_HARNESS__ as CoverageHarness;

      // Capture real natives before any patching
      const realObserve = MutationObserver.prototype.observe;
      const realCompare = Node.prototype.compareDocumentPosition;
      const realInsertAdj = Element.prototype.insertAdjacentElement;
      const realInsertRule = CSSStyleSheet.prototype.insertRule;

      const c = document.createElement('div');
      c.appendChild(document.createElement('qiankun-head'));
      document.body.appendChild(c);
      const sb = h.sandbox.createSandbox('dyn-common-edge', {
        container: c,
        provisionContainerHead: false,
        styleIsolation: true,
        assetBaseURI: `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`,
      });
      await sb.mount(c);
      const sDoc = sb.instance.globalThis.document;
      const vHead = c.querySelector('qiankun-head')!;

      // 1. Read createElement & querySelector while set to non-function (setter ignores non-functions)
      const sDocRec = sDoc as unknown as Record<string, unknown>;
      sDocRec.createElement = 'not-a-fn';
      sDocRec.querySelector = 'not-a-fn';
      const nonFnCreate = typeof sDocRec.createElement;
      const nonFnQuery = typeof sDocRec.querySelector;
      sDocRec.createElement = undefined;
      sDocRec.querySelector = undefined;

      // 2. Constructable CSSStyleSheet (ownerNode === null -> L617 false branch)
      const constructable = new CSSStyleSheet();
      constructable.insertRule('.constructable { color: blue; }', 0);

      // 3. insertAdjacentElement on unpatched document.head (L562 false) and invalid position (L563 default / L580)
      const hostStyleAdj = document.createElement('style');
      document.head.insertAdjacentElement('beforeend', hostStyleAdj);
      hostStyleAdj.remove();
      let badAdjThrew = false;
      try {
        vHead.insertAdjacentElement('invalid-pos' as InsertPosition, sDoc.createElement('style'));
      } catch {
        badAdjThrew = true;
      }

      // 4. Append Text node (common.ts L286 false) and non-hijacking <meta> (common.ts L287 default / L432 / L436)
      const staticMeta1 = document.createElement('meta');
      const staticMeta2 = document.createElement('meta');
      vHead.appendChild(staticMeta1);
      vHead.appendChild(document.createTextNode(' '));
      vHead.appendChild(staticMeta2);

      // 5. Dynamic styles: move already-recorded style (L202-203, L217), getStaticChildNode with remaining > 0 (L126-127),
      //    empty style without CSSOM rules (L497 false), body-targeted style (forStandardSandbox L810 false),
      //    failing external link on replay (L836 onerror), and replay ordering where lastReplayedElement follows refNode (L845-850)
      const stFirst = sDoc.createElement('style');
      stFirst.textContent = '.st-first { color: red; }';
      vHead.insertBefore(stFirst, staticMeta2); // refNo = 2 (after staticMeta1 + textNode)

      const stSecond = sDoc.createElement('style');
      stSecond.textContent = '.st-second { color: green; }';
      vHead.insertBefore(stSecond, staticMeta1); // refNo = 0 -> placed BEFORE stFirst in DOM, so ledger orders stSecond then stFirst
      // Move stFirst before stSecond -> hits recordDynamicStyleSheetElement splice (L202-203) and breaks at L217!
      vHead.insertBefore(stFirst, stSecond);
      // Move stSecond after staticMeta2 (recordedIndex !== -1, and compareDocumentPosition hits break)
      vHead.appendChild(stSecond);
      // Now craft replay where ledger has stAfter (at staticMeta2, refNo=2) THEN stBefore (at staticMeta1, refNo=0)?
      // Actually: if stAfter is retained at end of vHead and stBefore is NOT retained with refNo=0? No, if stAfter is inserted at refNo=2 and stSecond has refNo=0?
      // Better: insert stRetained at refNo=2, then insert stNew at refNo=0 AFTER stRetained? No, ledger sorts by DOM order.
      // How does L845-850 trigger? When a static node is moved/inserted between unmount & remount, OR when stA has refNo=2 and stB (later in ledger) has refNo=1!
      // Specifically: insert stA before staticMeta2 (refNo=2), then insert stB after staticMeta2 (no refNo), then during remount insert staticMeta2 BEFORE staticMeta1 or record stB before staticMeta1 while stA stays retained!
      // Wait: if stA is inserted before staticMeta2 (refNo=2), then stB is inserted before staticMeta1 (refNo=0) in ANOTHER parent or while vHead has staticMeta1 removed?
      // Even simpler: while stA is at staticMeta2 (refNo=2), append stB at end, THEN before unmount insert stA before staticMeta1? No, record updates refNo.
      // What if we remove staticMeta1 BEFORE inserting stB before staticMeta2 (so stB gets refNo=1 while stA had refNo=2 AND stB is AFTER stA in DOM!)?
      // YES!! Watch:
      //   1. vHead has [staticMeta1 (0), text (1), staticMeta2 (2)]. Insert stA before staticMeta2 -> stA gets refNo = 2!
      //   2. Remove staticMeta1 -> vHead now has [text (0), stA, staticMeta2 (1)].
      //   3. Insert stB before staticMeta2 (AFTER stA!) -> stB gets refNo = 1 (LESS than stA's refNo = 2) while sitting AFTER stA in the ledger!!
      //   4. On remount, stA is replayed at refNo=2 (after staticMeta2), then stB looks up refNo=1 (BEFORE stA!), so lastReplayedElement (stA) is AFTER refNode -> triggers L845-850 (`refNode = lastReplayedElement.nextSibling`)!!
      const stA = sDoc.createElement('style');
      stA.textContent = '.st-a { color: pink; }';
      vHead.insertBefore(stA, staticMeta2); // refNo = 2
      staticMeta1.remove();
      const stB = sDoc.createElement('style');
      stB.textContent = '.st-b { color: purple; }';
      vHead.insertBefore(stB, staticMeta2); // refNo = 1, after stA in ledger!

      const emptyStyle = sDoc.createElement('style'); // no CSSOM rules -> rebuildCSSRules L497 false
      vHead.appendChild(emptyStyle);

      const bodyStyle = sDoc.createElement('style');
      bodyStyle.textContent = '.body-st { color: orange; }';
      sDoc.body.appendChild(bodyStyle); // target === 'body' -> L810 false

      const badLink = sDoc.createElement('link');
      badLink.rel = 'stylesheet';
      badLink.href = `${h.SUB_APP_ENTRIES['sub-classic']}/does-not-exist-replay-404.css`;
      vHead.appendChild(badLink); // replayed link hits L836 onerror

      // 6. removeChild of a hijacking element WITH sandboxConfig that is NOT in vHead (common.ts L462 false & L184 false)
      const strayOwnedStyle = sDoc.createElement('style');
      const otherHost = document.createElement('div');
      document.body.appendChild(otherHost);
      const sbOther = h.sandbox.createSandbox('other-owner-sb', { container: otherHost });
      await sbOther.mount(otherHost);
      const otherHead = otherHost.querySelector('qiankun-head')!;
      otherHead.appendChild(strayOwnedStyle); // gives strayOwnedStyle a sandboxConfig
      let removeOtherThrew = false;
      try {
        vHead.removeChild(strayOwnedStyle);
      } catch {
        removeOtherThrew = true;
      }
      // Remove from otherHead twice via re-attribution of an already-removed style (L184 false)
      otherHead.removeChild(strayOwnedStyle);
      vHead.appendChild(strayOwnedStyle); // previousConfig existed, recordedIndex === -1 -> L184 false!
      await sbOther.dispose();
      otherHost.remove();

      // Remove emptyStyle from DOM BEFORE unmount so its sheet is null (hits rebuildCSSRules L497 false branch on remount)
      emptyStyle.remove();

      // Unmount, restore static nodes (3 static nodes so refNo=2 and refNo=1 both resolve!), and remount
      await sb.unmount();
      // Remove all dynamic styles from vHead & body so replay runs for every one of them
      vHead.innerHTML = '';
      vHead.appendChild(document.createElement('meta'));
      vHead.appendChild(document.createElement('meta'));
      vHead.appendChild(document.createElement('meta'));
      bodyStyle.remove();
      await sb.mount(c);

      // 7. Rebuild when <qiankun-head> is missing throws container-head-missing (L813-814)
      await sb.unmount();
      c.querySelector('qiankun-head')?.remove();
      let rebuildHeadMissingCode = '';
      try {
        await sb.mount(c);
      } catch (e) {
        rebuildHeadMissingCode = (e as { code?: string }).code ?? String(e);
      }
      // Re-add head, mount, test detached stylesheet without href (L331) and detached script with refChild inside vHead (L420)
      const freshHead = document.createElement('qiankun-head');
      c.insertBefore(freshHead, c.firstChild);
      await sb.mount(c);
      const liveHead = c.querySelector('qiankun-head')!;
      const anchorInHead = document.createElement('meta');
      liveHead.appendChild(anchorInHead);
      c.remove(); // detach container!
      const detachedPlainStyle = sDoc.createElement('style');
      detachedPlainStyle.textContent = '.detached-plain { color: teal; }';
      liveHead.appendChild(detachedPlainStyle); // L331 no href!
      detachedPlainStyle.remove();
      const detachedRefScript = sDoc.createElement('script');
      detachedRefScript.textContent = 'window.__DETACHED_REF_RAN__ = true;';
      liveHead.insertBefore(detachedRefScript, anchorInHead); // refChild.parentNode === this -> L420 false branch!

      await sb.dispose();

      // 8. styleIsolation: false sandbox covering:
      //    - getStaticNodeNo skipping dynamic sibling (common.ts L111)
      //    - custom nodeTransformer returning already-recorded style (common.ts L202-203)
      //    - detached <link rel="stylesheet" href="..."> keeping href (common.ts L331)
      //    - replayed 404 <link rel="stylesheet"> hitting styleElement.onerror (forStandardSandbox.ts L848)
      const cNoIso = document.createElement('div');
      document.body.appendChild(cNoIso);
      let recordedTarget: HTMLStyleElement | undefined;
      const sbNoIso = h.sandbox.createSandbox('no-iso-dyn-edge', {
        container: cNoIso,
        styleIsolation: false,
        assetBaseURI: `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`,
        nodeTransformer: <T extends Node>(node: T, opts: Parameters<typeof h.shared.transpileAssets>[2]): T => {
          if (node instanceof HTMLStyleElement && node.dataset.returnExisting === '1' && recordedTarget) {
            return recordedTarget as unknown as T;
          }
          return h.shared.transpileAssets(node, `${h.SUB_APP_ENTRIES['sub-classic']}/index.html`, opts);
        },
      });
      await sbNoIso.mount(cNoIso);
      const noIsoDoc = sbNoIso.instance.globalThis.document;
      const noIsoHead = cNoIso.querySelector('qiankun-head')!;
      const m1 = document.createElement('meta');
      noIsoHead.appendChild(m1);
      const dyn1 = noIsoDoc.createElement('style');
      dyn1.textContent = '.d1 {}';
      noIsoHead.insertBefore(dyn1, m1);
      recordedTarget = dyn1;
      // Insert dyn2 BEFORE m1 (after dyn1, which is a dynamic sibling -> hits getStaticNodeNo L111 false!)
      const dyn2 = noIsoDoc.createElement('style');
      dyn2.textContent = '.d2 {}';
      noIsoHead.insertBefore(dyn2, m1);
      // Insert a fresh style whose transformer returns already-recorded dyn1 -> hits recordDynamicStyleSheetElement L202-203!
      const dupTrigger = noIsoDoc.createElement('style');
      dupTrigger.dataset.returnExisting = '1';
      noIsoHead.appendChild(dupTrigger);
      // 404 link with styleIsolation: false keeps href -> replay triggers styleElement.onerror (L848)
      const badLinkNoIso = noIsoDoc.createElement('link');
      badLinkNoIso.rel = 'stylesheet';
      badLinkNoIso.href = `${h.SUB_APP_ENTRIES['sub-classic']}/nonexistent-noiso-404.css`;
      noIsoHead.appendChild(badLinkNoIso);
      await sbNoIso.unmount();
      badLinkNoIso.remove();
      await sbNoIso.mount(cNoIso);
      // Detached <link rel="stylesheet" href="..."> -> hits common.ts L331 with href truthy
      cNoIso.remove();
      const detachedLink = noIsoDoc.createElement('link');
      detachedLink.rel = 'stylesheet';
      detachedLink.href = `${h.SUB_APP_ENTRIES['sub-classic']}/detached-link.css`;
      noIsoHead.appendChild(detachedLink);
      detachedLink.remove();
      await sbNoIso.dispose();

      // Sole-owner container.dataset.name externally mutated before unmount (container.ts L87)
      const cMut = document.createElement('div');
      document.body.appendChild(cMut);
      const sbMut = h.sandbox.createSandbox('mut-name-app', { container: cMut });
      await sbMut.mount(cMut);
      cMut.dataset.name = 'external-owner';
      await sbMut.dispose();
      const preservedExternalName = cMut.dataset.name === 'external-owner';
      cMut.remove();

      // Double cleanup on prepareSandboxContainer must be idempotent and not evict co-owners (container.ts L84)
      const cDupOwner = document.createElement('div');
      document.body.appendChild(cDupOwner);
      const prepA = h.sandbox.prepareSandboxContainer(cDupOwner, 'dup-owner-a');
      const prepB = h.sandbox.prepareSandboxContainer(cDupOwner, 'dup-owner-b');
      prepA.cleanup();
      prepA.cleanup();
      const ownerBPreservedAfterDoubleCleanup = cDupOwner.dataset.name === 'dup-owner-b';
      prepB.cleanup();
      const ownerClearedAfterB = !cDupOwner.hasAttribute('data-name');
      cDupOwner.remove();

      // Unrecorded live CSSOM <style> re-attached during mount (common.ts L481 if (cssRules) false branch)
      const cLiveCssom = document.createElement('div');
      document.body.appendChild(cLiveCssom);
      const prepLiveCssom = h.sandbox.prepareSandboxContainer(cLiveCssom, 'live-cssom-app');
      const sbLiveCssom = h.sandbox.createSandbox('live-cssom-app', { container: cLiveCssom });
      const liveDoc = sbLiveCssom.instance.globalThis.document;
      const liveCssomHead = liveDoc.head;
      const liveStyle = liveDoc.createElement('style');
      liveCssomHead.appendChild(liveStyle);
      // Wipe vHead without going through removeChild (simulates first-mount-after-wipe race)
      liveCssomHead.textContent = '';
      // When attachRecordedStylesheets re-inserts liveStyle, immediately insert a CSSOM rule before rebuildCSSRules runs
      const liveObs = new MutationObserver(() => {
        if (liveStyle.isConnected && liveStyle.sheet && liveStyle.sheet.cssRules.length === 0) {
          liveStyle.sheet.insertRule('.live-unrecorded { color: rgb(0, 128, 0); }', 0);
        }
      });
      liveObs.observe(liveCssomHead, { childList: true });
      await sbLiveCssom.mount(cLiveCssom);
      liveObs.disconnect();
      const liveCssomRuleCount = liveStyle.sheet?.cssRules.length ?? 0;
      await sbLiveCssom.dispose();
      prepLiveCssom.cleanup();
      cLiveCssom.remove();

      // Retained element from a disposed sandbox cleanly re-attributes when inserted into active sandbox B's head
      const cDispA = document.createElement('div');
      const cDispB = document.createElement('div');
      document.body.append(cDispA, cDispB);
      const sbDispA = h.sandbox.createSandbox('disposed-node-a', { container: cDispA });
      const orphanStyle = sbDispA.instance.globalThis.document.createElement('style');
      await sbDispA.dispose();
      const sbDispB = h.sandbox.createSandbox('disposed-node-b', { container: cDispB });
      await sbDispB.mount(cDispB);
      sbDispB.instance.globalThis.document.head.appendChild(orphanStyle);
      const reattributedToB = cDispB.contains(orphanStyle);
      orphanStyle.remove();
      await sbDispB.dispose();
      cDispA.remove();
      cDispB.remove();

      // Non-HTML namespace elements (SVG <link>/<style>/<script>, direct & via DocumentFragment) must pass through natively
      const cSvg = document.createElement('div');
      document.body.appendChild(cSvg);
      let svgTransformCount = 0;
      const sbSvg = h.sandbox.createSandbox('svg-passthrough', {
        container: cSvg,
        nodeTransformer: (node) => {
          svgTransformCount += 1;
          return node;
        },
      });
      await sbSvg.mount(cSvg);
      const svgNs = 'http://www.w3.org/2000/svg';
      const svgHead = sbSvg.instance.globalThis.document.head;
      const svgLink = document.createElementNS(svgNs, 'link');
      const svgStyle = document.createElementNS(svgNs, 'style');
      const svgScript = document.createElementNS(svgNs, 'script');
      const svgFrag = document.createDocumentFragment();
      const svgFragStyle = document.createElementNS(svgNs, 'style');
      svgFrag.appendChild(svgFragStyle);
      svgHead.appendChild(svgLink);
      svgHead.insertBefore(svgStyle, svgLink);
      svgHead.appendChild(svgScript);
      svgHead.appendChild(svgFrag);
      const svgPassthroughOk =
        svgTransformCount === 0 &&
        cSvg.contains(svgLink) &&
        cSvg.contains(svgStyle) &&
        cSvg.contains(svgScript) &&
        cSvg.contains(svgFragStyle);
      svgHead.removeChild(svgLink);
      await sbSvg.dispose();
      cSvg.remove();

      // Function.prototype.toString defined as an accessor descriptor must not throw Invalid property descriptor in rebindTarget2Fn
      const origToStringDesc = Object.getOwnPropertyDescriptor(Function.prototype, 'toString')!;
      const origToStringFn = Function.prototype.toString;
      let accessorToStringOk = false;
      try {
        Object.defineProperty(Function.prototype, 'toString', {
          get: () => origToStringFn,
          configurable: true,
          enumerable: false,
        });
        const sbAcc = h.sandbox.createSandbox('accessor-tostring');
        await sbAcc.mount();
        const boundAtob = sbAcc.instance.globalThis.atob;
        accessorToStringOk = typeof boundAtob === 'function' && boundAtob.toString().includes('atob');
        await sbAcc.dispose();
      } finally {
        Object.defineProperty(Function.prototype, 'toString', origToStringDesc);
      }

      // Verify prototypes cleanly restored (and restore if anything leaked)
      const protosRestored =
        MutationObserver.prototype.observe === realObserve &&
        Node.prototype.compareDocumentPosition === realCompare &&
        Element.prototype.insertAdjacentElement === realInsertAdj &&
        CSSStyleSheet.prototype.insertRule === realInsertRule;

      return {
        nonFnCreate,
        nonFnQuery,
        constructableRules: constructable.cssRules.length,
        badAdjThrew,
        removeOtherThrew,
        rebuildHeadMissingCode,
        preservedExternalName,
        ownerBPreservedAfterDoubleCleanup,
        ownerClearedAfterB,
        liveCssomRuleCount,
        reattributedToB,
        svgPassthroughOk,
        accessorToStringOk,
        protosRestored,
      };
    });

    expect(result).toEqual({
      nonFnCreate: 'function',
      nonFnQuery: 'function',
      constructableRules: 1,
      badAdjThrew: true,
      removeOtherThrew: true,
      rebuildHeadMissingCode: 'container-head-missing',
      preservedExternalName: true,
      ownerBPreservedAfterDoubleCleanup: true,
      ownerClearedAfterB: true,
      liveCssomRuleCount: 1,
      reattributedToB: true,
      svgPassthroughOk: true,
      accessorToStringOk: true,
      protosRestored: true,
    });
  });
});
