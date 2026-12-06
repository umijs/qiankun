/**
 * Native ESM sub app: lifecycles exported from the entry module namespace,
 * picked up by the qiankun ESM sandbox engine.
 */
import { getCount, increment } from './modules/counter.js';
import { readSelfFlag } from './modules/flags.js';

// pollute the sandboxed window; must never be visible from the main realm
window.__ESM_POLLUTION__ = 'from-sub-esm';

let mountCount = 0;
let bootstrapContext;

export async function bootstrap(context) {
  bootstrapContext = context;
}

export async function mount(props) {
  mountCount += 1;
  increment();
  const root = (props?.container ?? document).querySelector('#esm-root');
  root.innerHTML = [
    '<h2 data-testid="esm-title">esm mounted</h2>',
    // getCount() proves the imported module executed in the same sandboxed graph
    `<p data-testid="esm-counters">mount:${mountCount},importedCount:${getCount()}</p>`,
    `<p data-testid="esm-main-global">${String(window.__MAIN_GLOBAL__)}</p>`,
    `<p data-testid="esm-extra-global">${
      typeof e2eExtraGlobal === 'undefined' ? 'missing' : String(e2eExtraGlobal)
    }</p>`,
    // bare dunder reads: __RUNTIME_FLAG__ was created at runtime by another module,
    // readSelfFlag() reads a flag written after its own module bindings were created
    `<p data-testid="esm-flags">runtime:${__RUNTIME_FLAG__},self:${readSelfFlag()}</p>`,
    '<button type="button" data-testid="esm-append-dynamic-module">append dynamic module</button>',
  ].join('');
  root.querySelector('[data-testid="esm-append-dynamic-module"]').addEventListener('click', () => {
    const ext = document.createElement('script');
    ext.type = 'module';
    ext.setAttribute('src', './modules/dynamic-module.js');
    ext.setAttribute('integrity', 'sha384-fakeHashShouldNotTriggerNativeSri');
    ext.addEventListener('load', () => {
      const p = document.createElement('p');
      p.dataset.testid = 'esm-dynamic-load';
      p.textContent = `loaded:${ext.getAttribute('src')}:${ext.dataset.consumed}:${ext.dataset.src ?? 'none'}:${ext.getAttribute('integrity')}`;
      root.appendChild(p);
    });
    document.head.appendChild(ext);

    const missing = document.createElement('script');
    missing.type = 'module';
    missing.setAttribute('src', './modules/does-not-exist-dynamic.js');
    missing.addEventListener('error', () => {
      const p = document.createElement('p');
      p.dataset.testid = 'esm-dynamic-error';
      p.textContent = 'error-fired';
      root.appendChild(p);
    });
    document.head.appendChild(missing);

    const inline = document.createElement('script');
    inline.type = 'module';
    inline.addEventListener('load', () => {
      const el = document.createElement('p');
      el.dataset.testid = 'esm-dynamic-inline-unexpected-load';
      el.textContent = 'unexpected-load';
      root.appendChild(el);
    });
    inline.textContent = `
      window.__DYNAMIC_INLINE_ESM__ = 'sandbox-inline';
      const r = document.querySelector('#esm-root');
      if (r) {
        const el = document.createElement('p');
        el.dataset.testid = 'esm-dynamic-inline';
        el.textContent = 'inline-ok';
        r.appendChild(el);
      }
    `;
    document.head.appendChild(inline);
    const inlineMeta = document.createElement('p');
    inlineMeta.dataset.testid = 'esm-dynamic-inline-meta';
    inlineMeta.textContent = `text:${inline.textContent.length}:consumed:${inline.dataset.consumed}`;
    root.appendChild(inlineMeta);

    const brokenInline = document.createElement('script');
    brokenInline.type = 'module';
    brokenInline.textContent = "import './modules/does-not-exist-inline.js';";
    brokenInline.addEventListener('error', () => {
      const p = document.createElement('p');
      p.dataset.testid = 'esm-dynamic-inline-error';
      p.textContent = 'inline-error-fired';
      root.appendChild(p);
    });
    document.head.appendChild(brokenInline);
  });
  if (bootstrapContext) {
    const probe = document.createElement('p');
    probe.dataset.testid = 'esm-bootstrap-context';
    probe.textContent = JSON.stringify({
      keys: Object.keys(bootstrapContext).sort(),
      name: bootstrapContext.name,
      entry: bootstrapContext.entry,
      frozen: Object.isFrozen(bootstrapContext),
    });
    root.appendChild(probe);
  }
}

export async function unmount(props) {
  const root = (props?.container ?? document).querySelector('#esm-root');
  if (root) root.innerHTML = '';
}

// standalone mode for local debugging
if (!window.__POWERED_BY_QIANKUN__) {
  void mount({});
}
