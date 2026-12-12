import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSandbox } from '../../../core/sandbox';
import { type IsolationPluginConfig } from '../../types';

let appSequence = 0;
const controllers: Array<ReturnType<typeof createSandbox>> = [];
const containers: HTMLElement[] = [];

const identityNodeTransformer: IsolationPluginConfig['nodeTransformer'] = (node) => node;

function createDocumentSandbox() {
  const container = document.createElement('div');
  container.innerHTML = '<qiankun-head></qiankun-head>';
  document.body.appendChild(container);
  containers.push(container);

  const controller = createSandbox(`document-view-${String(appSequence++)}`, {
    container,
    nodeTransformer: identityNodeTransformer,
    fetch: window.fetch,
  });
  controllers.push(controller);
  return {
    container,
    controller,
    sandboxDocument: controller.instance.globalThis.document,
  };
}

describe.sequential('documentView createElement and querySelector caching', () => {
  const nativeCreateElement = document.createElement;
  const nativeQuerySelector = document.querySelector;

  afterEach(async () => {
    document.createElement = nativeCreateElement;
    document.querySelector = nativeQuerySelector;
    await Promise.all(controllers.splice(0).map(async (controller) => controller.dispose()));
    containers.splice(0).forEach((container) => container.remove());
  });

  it('caches wrapper identity while underlying methods are unchanged and preserves length === 0', () => {
    const { sandboxDocument } = createDocumentSandbox();

    const ce1 = sandboxDocument.createElement;
    const ce2 = sandboxDocument.createElement;
    expect(ce1).toBe(ce2);
    expect(ce1.length).toBe(0);

    const qs1 = sandboxDocument.querySelector;
    const qs2 = sandboxDocument.querySelector;
    expect(qs1).toBe(qs2);
    expect(qs1.length).toBe(0);
  });

  it('observes host patches installed after the sandbox wrapper was already cached', () => {
    const { sandboxDocument } = createDocumentSandbox();

    // Prime the single-entry caches before the host installs its patches.
    const initialCreateElement = sandboxDocument.createElement;
    const initialQuerySelector = sandboxDocument.querySelector;
    expect(initialCreateElement('span').tagName).toBe('SPAN');

    const hostCreatedTags: string[] = [];
    const hostPatchedCreateElement = function hostCreateElement(
      this: Document,
      tagName: string,
      options?: ElementCreationOptions,
    ) {
      hostCreatedTags.push(tagName);
      return nativeCreateElement.call(this, tagName, options);
    } as typeof document.createElement;
    document.createElement = hostPatchedCreateElement;

    const hostQueriedSelectors: string[] = [];
    const hostPatchedQuerySelector = function hostQuerySelector(this: Document, selector: string) {
      hostQueriedSelectors.push(selector);
      return nativeQuerySelector.call(this, selector);
    } as typeof document.querySelector;
    document.querySelector = hostPatchedQuerySelector;

    const updatedCreateElement = sandboxDocument.createElement;
    const updatedQuerySelector = sandboxDocument.querySelector;
    expect(updatedCreateElement).not.toBe(initialCreateElement);
    expect(updatedCreateElement).toBe(sandboxDocument.createElement);
    expect(updatedQuerySelector).not.toBe(initialQuerySelector);
    expect(updatedQuerySelector).toBe(sandboxDocument.querySelector);

    const div = sandboxDocument.createElement('div');
    expect(div.tagName).toBe('DIV');
    expect(hostCreatedTags).toEqual(['div']);

    sandboxDocument.querySelector('.non-existent-probe');
    expect(hostQueriedSelectors).toEqual(['.non-existent-probe']);
  });

  it('supports two-layer monkey-patches without infinite recursion and restores layers cleanly', () => {
    const { container, sandboxDocument } = createDocumentSandbox();
    const ceTrace: string[] = [];

    const origCreateElement1 = sandboxDocument.createElement;
    sandboxDocument.createElement = function layer1(this: Document, tagName: string, options?: ElementCreationOptions) {
      ceTrace.push(`layer1:${tagName}`);
      return origCreateElement1.call(this, tagName, options);
    } as typeof document.createElement;

    const origCreateElement2 = sandboxDocument.createElement;
    sandboxDocument.createElement = function layer2(this: Document, tagName: string, options?: ElementCreationOptions) {
      ceTrace.push(`layer2:${tagName}`);
      return origCreateElement2.call(this, tagName, options);
    } as typeof document.createElement;

    const el = sandboxDocument.createElement('section');
    expect(el.tagName).toBe('SECTION');
    expect(ceTrace).toEqual(['layer2:section', 'layer1:section']);

    // Unroll layer2 back to layer1.
    ceTrace.length = 0;
    sandboxDocument.createElement = origCreateElement2;
    expect(sandboxDocument.createElement('article').tagName).toBe('ARTICLE');
    expect(ceTrace).toEqual(['layer1:article']);

    // Unroll layer1 back to native.
    ceTrace.length = 0;
    sandboxDocument.createElement = origCreateElement1;
    expect(sandboxDocument.createElement('aside').tagName).toBe('ASIDE');
    expect(ceTrace).toEqual([]);

    // Verify two-layer monkey-patching on querySelector as well (while head/body remain virtualized).
    const qsTrace: string[] = [];
    const origQuerySelector1 = sandboxDocument.querySelector;
    sandboxDocument.querySelector = function qsLayer1(this: Document, selector: string) {
      qsTrace.push(`qs1:${selector}`);
      return origQuerySelector1.call(this, selector);
    } as typeof document.querySelector;

    const origQuerySelector2 = sandboxDocument.querySelector;
    sandboxDocument.querySelector = function qsLayer2(this: Document, selector: string) {
      qsTrace.push(`qs2:${selector}`);
      return origQuerySelector2.call(this, selector);
    } as typeof document.querySelector;

    expect(sandboxDocument.querySelector('body')).toBe(container);
    expect(sandboxDocument.querySelector('head')).toBe(container.querySelector('qiankun-head'));
    expect(qsTrace).toEqual([]);

    sandboxDocument.querySelector('.probe');
    expect(qsTrace).toEqual(['qs2:.probe', 'qs1:.probe']);
  });

  it('unwraps repeated save/restore cycles without nesting wrappers or overflowing the stack', () => {
    const { sandboxDocument } = createDocumentSandbox();

    const firstCe = sandboxDocument.createElement;
    const firstQs = sandboxDocument.querySelector;

    for (let i = 0; i < 5000; i++) {
      const savedCe = sandboxDocument.createElement;
      sandboxDocument.createElement = savedCe;

      const savedQs = sandboxDocument.querySelector;
      sandboxDocument.querySelector = savedQs;
    }

    expect(sandboxDocument.createElement).toBe(firstCe);
    expect(sandboxDocument.querySelector).toBe(firstQs);
    expect(sandboxDocument.createElement('div').tagName).toBe('DIV');
    expect(sandboxDocument.querySelector('.does-not-exist')).toBeNull();

    // Also verify repeated patch -> restore cycles do not nest wrappers.
    for (let i = 0; i < 2000; i++) {
      const savedCe = sandboxDocument.createElement;
      sandboxDocument.createElement = function tempPatch(tag: string) {
        return savedCe(tag);
      } as typeof document.createElement;
      // Trigger cache fill for tempPatch before restoring.
      expect(sandboxDocument.createElement).not.toBe(savedCe);
      sandboxDocument.createElement = savedCe;
    }

    expect(sandboxDocument.createElement('p').tagName).toBe('P');
  });

  it('clears overrides when assigned undefined or null', () => {
    const { sandboxDocument } = createDocumentSandbox();
    const overrideCe = vi.fn((tagName: string) => nativeCreateElement.call(document, tagName));
    const overrideQs = vi.fn((selector: string) => nativeQuerySelector.call(document, selector));

    sandboxDocument.createElement = overrideCe as unknown as typeof document.createElement;
    sandboxDocument.querySelector = overrideQs as unknown as typeof document.querySelector;

    sandboxDocument.createElement('div');
    sandboxDocument.querySelector('.a');
    expect(overrideCe).toHaveBeenCalledTimes(1);
    expect(overrideQs).toHaveBeenCalledTimes(1);

    (sandboxDocument as unknown as Record<string, unknown>).createElement = undefined;
    (sandboxDocument as unknown as Record<string, unknown>).querySelector = null;

    overrideCe.mockClear();
    overrideQs.mockClear();

    expect(sandboxDocument.createElement('div').tagName).toBe('DIV');
    expect(sandboxDocument.querySelector('.a')).toBeNull();
    expect(overrideCe).not.toHaveBeenCalled();
    expect(overrideQs).not.toHaveBeenCalled();
  });

  it('preserves 0-arg WebIDL TypeError and 1/2/3+ argument passthrough', () => {
    const { sandboxDocument } = createDocumentSandbox();

    // happy-dom does not enforce WebIDL arity on Document.prototype.createElement/querySelector;
    // install WebIDL-faithful arity-checking host methods to prove the wrapper forwards 0/1/2/3+ args verbatim.
    const ceCalls: Array<{ self: unknown; argc: number; args: unknown[] }> = [];
    document.createElement = function strictCreateElement(this: Document) {
      // eslint-disable-next-line prefer-rest-params
      const args = Array.from(arguments);
      ceCalls.push({ self: this, argc: args.length, args });
      if (args.length === 0) {
        throw new TypeError(
          "Failed to execute 'createElement' on 'Document': 1 argument required, but only 0 present.",
        );
      }
      return nativeCreateElement.call(this, args[0] as string, args[1] as ElementCreationOptions | undefined);
    } as typeof document.createElement;

    const qsCalls: Array<{ self: unknown; argc: number; args: unknown[] }> = [];
    document.querySelector = function strictQuerySelector(this: Document) {
      // eslint-disable-next-line prefer-rest-params
      const args = Array.from(arguments);
      qsCalls.push({ self: this, argc: args.length, args });
      if (args.length === 0) {
        throw new TypeError(
          "Failed to execute 'querySelector' on 'Document': 1 argument required, but only 0 present.",
        );
      }
      return nativeQuerySelector.call(this, args[0] as string);
    } as typeof document.querySelector;

    const ce = sandboxDocument.createElement as unknown as (...args: unknown[]) => HTMLElement;
    const qs = sandboxDocument.querySelector as unknown as (...args: unknown[]) => Element | null;

    expect(() => ce()).toThrow(TypeError);
    const opts = { is: 'x-demo' };
    ce('div');
    ce('div', opts);
    ce('div', opts, 'extra-3', 'extra-4');

    expect(ceCalls).toEqual([
      { self: document, argc: 0, args: [] },
      { self: document, argc: 1, args: ['div'] },
      { self: document, argc: 2, args: ['div', opts] },
      { self: document, argc: 4, args: ['div', opts, 'extra-3', 'extra-4'] },
    ]);

    expect(() => qs()).toThrow(TypeError);
    qs('.one');
    qs('.two', 'arg2');
    qs('.three', 'arg2', 'arg3', 'arg4');

    expect(qsCalls).toEqual([
      { self: document, argc: 0, args: [] },
      { self: document, argc: 1, args: ['.one'] },
      { self: document, argc: 2, args: ['.two', 'arg2'] },
      { self: document, argc: 4, args: ['.three', 'arg2', 'arg3', 'arg4'] },
    ]);
  });

  it('keeps stable addEventListener/removeEventListener identity and isolates app overrides from native document', async () => {
    const { controller, sandboxDocument } = createDocumentSandbox();
    const nativeDocAdd = document.addEventListener;
    const nativeDocRemove = document.removeEventListener;

    const add1 = sandboxDocument.addEventListener;
    const add2 = sandboxDocument.addEventListener;
    const remove1 = sandboxDocument.removeEventListener;
    const remove2 = sandboxDocument.removeEventListener;
    expect(add1).toBe(add2);
    expect(remove1).toBe(remove2);

    await controller.mount();
    expect(sandboxDocument.addEventListener).toBe(add1);
    expect(sandboxDocument.removeEventListener).toBe(remove1);

    const trace: string[] = [];
    sandboxDocument.addEventListener = function customAdd(
      this: Document,
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) {
      trace.push(`add:${type}`);
      return add1.call(this, type, listener, options);
    } as typeof document.addEventListener;

    // Override stays isolated to this sandbox document view and never mutates native document.
    expect(document.addEventListener).toBe(nativeDocAdd);
    expect(document.removeEventListener).toBe(nativeDocRemove);

    const handler = vi.fn();
    sandboxDocument.addEventListener('doc-view-override', handler);
    expect(trace).toEqual(['add:doc-view-override']);
    document.dispatchEvent(new Event('doc-view-override'));
    expect(handler).toHaveBeenCalledTimes(1);

    // Restoring original reference clears the override cleanly.
    sandboxDocument.addEventListener = add1;
    expect(sandboxDocument.addEventListener).toBe(add1);

    await controller.unmount();
    document.dispatchEvent(new Event('doc-view-override'));
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
