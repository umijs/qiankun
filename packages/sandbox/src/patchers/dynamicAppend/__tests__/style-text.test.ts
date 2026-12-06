import { Deferred } from '@qiankunjs/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type CreateSandboxOptions } from '../../../core/sandbox';

const controllers: Array<ReturnType<typeof createSandbox>> = [];
const containers: HTMLElement[] = [];
let sequence = 0;

function createController(options: Partial<CreateSandboxOptions> = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const name = `style-text-${String(sequence++)}`;
  const controller = createSandbox(name, { container, styleIsolation: true, ...options });
  controllers.push(controller);
  return { container, controller, name };
}

describe.sequential('owned style content updates', () => {
  afterEach(async () => {
    for (const controller of controllers.splice(0)) await controller.dispose();
    for (const container of containers.splice(0)) container.remove();
  });

  it.each(['innerHTML', 'textContent'] as const)(
    'scopes %s synchronously, including empty styles and repeated source',
    async (property) => {
      const { container, controller, name } = createController();
      await controller.mount();
      const style = document.createElement('style');
      container.appendChild(style);
      const css = '.theme { color: red }';
      style[property] = css;
      expect(style.textContent).toBe(`@scope ([data-name="${name}"]) {\n${css}\n}`);
      style[property] = css;
      expect(style.textContent?.match(/@scope/g)).toHaveLength(1);
      style[property] = '';
      expect(style.textContent).toBe('');
      expect(style.childNodes).toHaveLength(0);
    },
  );

  it.each([undefined, 'https://micro.example/app/index.html'])(
    'shares the resource base between insertion and updates (assetBaseURI=%s)',
    async (assetBaseURI) => {
      const base = document.createElement('base');
      base.href = 'https://host.example/shell/index.html';
      document.head.appendChild(base);
      const fetch = vi
        .fn<typeof window.fetch>()
        .mockImplementation(() => Promise.resolve(new Response('.imported {}')));
      try {
        const { container, controller } = createController({ assetBaseURI, fetch });
        await controller.mount();
        const style = document.createElement('style');
        const css = '.icon { background: url("./icon.svg") }';
        style.textContent = css;
        container.querySelector('qiankun-head')!.appendChild(style);
        expect(style.textContent).toContain(new URL('./icon.svg', assetBaseURI ?? base.href).href);
        base.href = 'https://host.example/changed/index.html';
        for (const property of ['innerHTML', 'textContent'] as const) {
          style[property] = css;
          expect(style.textContent).toContain(new URL('./icon.svg', assetBaseURI ?? base.href).href);
          style[property] = '@import "./theme.css";';
          await vi.waitFor(() => expect(style.textContent).toContain('.imported'));
          expect(fetch).toHaveBeenLastCalledWith(new URL('./theme.css', assetBaseURI ?? base.href).href, {
            signal: expect.any(AbortSignal),
          });
        }
        const empty = document.createElement('style');
        container.querySelector('qiankun-head')!.appendChild(empty);
        empty.textContent = css;
        expect(empty.textContent).toContain(new URL('./icon.svg', assetBaseURI ?? base.href).href);
      } finally {
        base.remove();
      }
    },
  );

  it('uses the live DOM owner for styles that did not pass through dynamic insertion', async () => {
    const { container, controller, name } = createController();
    await controller.mount();
    const target = document.createElement('div');
    container.appendChild(target);
    target.innerHTML = '<style>.old { color: red }</style>';
    const style = target.querySelector('style')!;
    style.innerHTML = '.new { color: blue }';
    expect(style.textContent).toContain(`@scope ([data-name="${name}"])`);
    expect(style.textContent).not.toContain('.old');
  });

  it('leaves host and non-isolated styles native, and scopes different owners independently', async () => {
    const first = createController();
    const second = createController();
    const native = createController({ styleIsolation: false });
    await Promise.all([first.controller.mount(), second.controller.mount(), native.controller.mount()]);
    for (const { container, name } of [first, second]) {
      const style = document.createElement('style');
      container.appendChild(style);
      style.textContent = '.theme { animation-name: zoom }';
      expect(style.textContent).toContain(`__qk_${name}_zoom`);
      expect(style.textContent).toContain(`[data-name="${name}"]`);
    }
    const host = document.createElement('style');
    const unisolated = document.createElement('style');
    native.container.appendChild(unisolated);
    for (const style of [host, unisolated]) {
      style.innerHTML = '.theme { color: red }';
      expect(style.textContent).toBe('.theme { color: red }');
    }
  });

  it('cancels superseded imports and ignores their late completion, even after a loader Text transfer', async () => {
    const firstResponse = new Deferred<Response>();
    const secondResponse = new Deferred<Response>();
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetch: typeof window.fetch = vi.fn((_input, init) => {
      signals.push(init?.signal);
      return signals.length === 1 ? firstResponse.promise : secondResponse.promise;
    });
    const { container, controller } = createController({ fetch });
    await controller.mount();
    const temporaryHost = document.createElement('style');
    temporaryHost.textContent = '@import "https://example.com/old.css";';
    controller.nodeTransformer(temporaryHost, { fetch });
    const live = document.createElement('style');
    const pendingText = temporaryHost.firstChild!;
    // writable-dom transfers the transformed Text rather than the temporary host element.
    live.appendChild(pendingText);
    const target = document.createElement('div');
    container.appendChild(target);
    target.appendChild(live);
    live.innerHTML = '@import "https://example.com/new.css";';
    expect(live.textContent).toBe('');
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    secondResponse.resolve(new Response('.new { color: blue }'));
    await vi.waitFor(() => expect(live.textContent).toContain('.new'));
    firstResponse.resolve(new Response('.old { color: red }'));
    // Wait for the old conversion to settle before checking the negative assertion. The token
    // is only a completion barrier here; the observable result must remain the newer content.
    await vi.waitFor(() => expect(Reflect.has(pendingText, Symbol.for('qiankun.style.pendingUpdate'))).toBe(false));
    expect(live.textContent).not.toContain('.old');
    expect(live.textContent).toContain('.new');
  });

  it('aborts a pending update on terminal disposal', async () => {
    const response = new Deferred<Response>();
    let signal: AbortSignal | null | undefined;
    const fetch: typeof window.fetch = vi.fn((_input, init) => {
      signal = init?.signal;
      return response.promise;
    });
    const { container, controller } = createController({ fetch });
    await controller.mount();
    const style = document.createElement('style');
    container.appendChild(style);
    style.textContent = '@import "https://example.com/pending.css";';
    const pendingText = style.firstChild!;
    await controller.dispose();
    expect(signal?.aborted).toBe(true);
    response.resolve(new Response('.late { color: red }'));
    await vi.waitFor(() => expect(Reflect.has(pendingText, Symbol.for('qiankun.style.pendingUpdate'))).toBe(false));
    expect(style.textContent).toBe('');
  });

  it('uses the asset lifetime of the owning bundled copy', async () => {
    const first = createController();
    await first.controller.mount();
    // A second module graph shares the realm's prototype patch, but not its asset WeakMap.
    vi.resetModules();
    const { createSandbox: createOtherSandbox } = await import('../../../core/sandbox');
    const response = new Deferred<Response>();
    let signal: AbortSignal | null | undefined;
    const fetch: typeof window.fetch = (_input, init) => {
      signal = init?.signal;
      return response.promise;
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const controller = createOtherSandbox('other-copy', { container, fetch, styleIsolation: true });
    controllers.push(controller);
    await controller.mount();
    const style = document.createElement('style');
    container.appendChild(style);
    style.innerHTML = '@import "https://example.com/other-copy.css";';
    await controller.dispose();
    expect(signal?.aborted).toBe(true);
    response.resolve(new Response('.late { color: red }'));
  });

  it('restores setters only after the last owner unmounts and reinstalls them on remount', async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'textContent');
    const first = createController();
    const second = createController();
    const patched = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'textContent');
    expect(patched).not.toEqual(original);
    await first.controller.mount();
    await second.controller.mount();
    await first.controller.unmount();
    expect(Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'textContent')).toEqual(patched);
    await second.controller.unmount();
    expect(Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'textContent')).toEqual(original);
    await first.controller.mount();
    const style = document.createElement('style');
    first.container.appendChild(style);
    style.textContent = '.remounted { color: blue }';
    expect(style.textContent).toContain('@scope');
  });

  it('does not clobber a later host setter patch on release', async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'innerHTML');
    const { controller } = createController();
    const patched = Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'innerHTML')!;
    const host = { ...patched, set: vi.fn() };
    Object.defineProperty(HTMLStyleElement.prototype, 'innerHTML', host);
    try {
      await controller.dispose();
      expect(Object.getOwnPropertyDescriptor(HTMLStyleElement.prototype, 'innerHTML')?.set).toBe(host.set);
    } finally {
      if (original) Object.defineProperty(HTMLStyleElement.prototype, 'innerHTML', original);
      else Reflect.deleteProperty(HTMLStyleElement.prototype, 'innerHTML');
    }
  });
});
